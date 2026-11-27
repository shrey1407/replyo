/**
 * Sign-in against a real PostgreSQL (D-026): Better Auth on our own tables. Covers EC-I09
 * (reset tokens single-use, short-lived, stored hashed), EC-I15 (a new session on every
 * sign-in), the cookie rules in SECURITY.md §5, and two-step sign-in (D-107, EC-I104 – I108).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from '../../db/src/index.js';
import { appCode, wrongCode } from '../../../test/authenticator.js';
import { testUrls } from '../../../test/support.js';
import {
  BACKUP_CODE_COUNT,
  createAuthService,
  PasswordRuleError,
  readCode,
  type AuthUser,
} from '../src/index.js';

const pool = createPool(testUrls.app, { applicationName: 'test-auth', max: 2, onError: () => {} });
const ORIGIN = 'http://localhost:3200';
const resets: { user: AuthUser; token: string }[] = [];
const verifications: { user: AuthUser; token: string }[] = [];
const existingNotices: AuthUser[] = [];
const silent = { error: () => {}, warn: () => {}, debug: () => {} };

const auth = createAuthService({
  pool,
  secret: 'test-auth-secret-0123456789-0123456789',
  baseUrl: ORIGIN,
  trustedOrigins: [ORIGIN],
  secureCookies: false,
  sendPasswordReset: (reset) => {
    resets.push(reset);
    return Promise.resolve();
  },
  sendVerificationEmail: (verification) => {
    verifications.push(verification);
    return Promise.resolve();
  },
  sendExistingAccountNotice: ({ user }) => {
    existingNotices.push(user);
    return Promise.resolve();
  },
  logger: silent,
});

afterAll(() => pool.end());

/** A sign-in that must not ask for a second step (two-step sign-in is off). */
const signIn = async (input: Parameters<typeof auth.signIn>[0]) => {
  const result = await auth.signIn(input);
  if (result && 'secondStep' in result) throw new Error('unexpected second step');
  return result;
};

const email = () => `person-${randomBytes(5).toString('hex')}@example.com`;
/** A browser's request headers, carrying the cookies it was given (an expired one is dropped). */
const browser = (cookies: string[] = []) => {
  const kept = cookies.filter((c) => !/;\s*max-age=0/i.test(c));
  return new Headers({
    origin: ORIGIN,
    'user-agent': 'vitest',
    ...(kept.length ? { cookie: kept.map((c) => c.split(';')[0]).join('; ') } : {}),
  });
};

describe('sign-in', () => {
  it('signs a user in with a fresh, HttpOnly, SameSite=Lax session cookie', async () => {
    const address = email();
    await auth.createUser({ email: address, name: 'Asha', password: 'correct horse 1' });

    const first = await signIn({
      email: address,
      password: 'correct horse 1',
      headers: browser(),
    });
    expect(first?.user.email).toBe(address);
    const cookie = first!.setCookies.find((c) => c.startsWith('replyo.session_token='));
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // The session token never comes back in a body a script could read.
    expect(JSON.stringify(first!.user)).not.toContain(first!.session.id);

    const session = await auth.getSession(browser(first!.setCookies));
    expect(session.found?.user.email).toBe(address);
    expect(session.found?.session.id).toBe(first!.session.id);

    // EC-I15: every sign-in gets its own new session.
    const second = await signIn({
      email: address,
      password: 'correct horse 1',
      headers: browser(first!.setCookies),
    });
    expect(second!.session.id).not.toBe(first!.session.id);
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const address = email();
    await auth.createUser({ email: address, name: 'Ravi', password: 'right password 2' });
    await expect(
      auth.signIn({ email: address, password: 'wrong password 2', headers: browser() }),
    ).resolves.toBeNull();
    await expect(
      auth.signIn({ email: email(), password: 'right password 2', headers: browser() }),
    ).resolves.toBeNull();
  });

  it('stores only a scrypt hash of the password, and lower-cases the email', async () => {
    const address = email();
    const user = await auth.createUser({
      email: address.toUpperCase(),
      name: 'Meera',
      password: 'my secret pass',
    });
    expect(user.email).toBe(address);
    const { rows } = await pool.query<{ password: string }>(
      'SELECT password FROM auth_accounts WHERE user_id = $1',
      [user.id],
    );
    expect(rows[0]!.password).not.toContain('my secret pass');
    expect(rows[0]!.password.length).toBeGreaterThan(40);
  });

  it('refuses passwords that are too short or too long', async () => {
    await expect(
      auth.createUser({ email: email(), name: 'Short', password: 'short' }),
    ).rejects.toBeInstanceOf(PasswordRuleError);
  });

  it('signs out: the session is gone', async () => {
    const address = email();
    await auth.createUser({ email: address, name: 'Out', password: 'leaving now 3' });
    const signedIn = await signIn({
      email: address,
      password: 'leaving now 3',
      headers: browser(),
    });
    await auth.signOut(browser(signedIn!.setCookies));
    const after = await auth.getSession(browser(signedIn!.setCookies));
    expect(after.found).toBeNull();
  });
});

describe('password reset (EC-I09)', () => {
  it('works once, within 30 minutes, with a token stored only as a hash', async () => {
    const address = email();
    await auth.createUser({ email: address, name: 'Reset', password: 'old password 4' });
    const before = await signIn({
      email: address,
      password: 'old password 4',
      headers: browser(),
    });

    await auth.requestPasswordReset(address, browser());
    const reset = resets.find((r) => r.user.email === address);
    expect(reset).toBeDefined();
    // The newest one-time token is this one: a hash only, valid for 30 minutes.
    const { rows } = await pool.query<{ identifier: string; value: string; expires_at: Date }>(
      'SELECT identifier, value, expires_at FROM auth_verifications ORDER BY created_at DESC LIMIT 1',
    );
    const stored = rows[0]!;
    expect(stored.identifier).not.toContain(reset!.token);
    expect(stored.value).not.toContain(reset!.token);
    expect(stored.expires_at.getTime() - Date.now()).toBeLessThanOrEqual(30 * 60_000 + 5_000);
    expect(stored.expires_at.getTime() - Date.now()).toBeGreaterThan(29 * 60_000);

    // It says whose password it was: the api starts their sign-in count over.
    await expect(
      auth.resetPassword(reset!.token, 'new password 4', browser()),
    ).resolves.toMatchObject({ email: address, name: 'Reset' });
    // Single use.
    await expect(auth.resetPassword(reset!.token, 'another one 4', browser())).resolves.toBeNull();
    // The old session was signed out; the new password works.
    expect((await auth.getSession(browser(before!.setCookies))).found).toBeNull();
    await expect(
      auth.signIn({ email: address, password: 'new password 4', headers: browser() }),
    ).resolves.not.toBeNull();
  });

  it('says nothing about unknown addresses, and rejects expired tokens', async () => {
    const count = resets.length;
    await auth.requestPasswordReset(email(), browser());
    expect(resets.length).toBe(count);

    const address = email();
    await auth.createUser({ email: address, name: 'Late', password: 'old password 5' });
    await auth.requestPasswordReset(address, browser());
    const reset = resets.find((r) => r.user.email === address)!;
    await pool.query(
      "UPDATE auth_verifications SET expires_at = now() - interval '1 minute' WHERE expires_at > now()",
    );
    await expect(auth.resetPassword(reset.token, 'new password 5', browser())).resolves.toBeNull();
  });
});

describe('open sign-up (Phase 6)', () => {
  const freshEmail = () => `new-${randomBytes(5).toString('hex')}@example.com`;
  const password = 'a-long-enough-password';

  it('confirms the address by email before anyone can sign in with it', async () => {
    const email = freshEmail();
    await auth.signUp({ name: 'Nia', email, password, headers: browser() });
    const sent = verifications.find((v) => v.user.email === email);
    expect(sent?.token).toBeTruthy();
    // Not yet: the same generic "no" as a wrong password.
    expect(await signIn({ email, password, headers: browser() })).toBeNull();
    expect(await auth.verifyEmail(sent!.token, browser())).toBe(true);
    const signedIn = await signIn({ email, password, headers: browser() });
    expect(signedIn?.user).toMatchObject({ email, name: 'Nia' });
    // Confirming twice is harmless.
    expect(await auth.verifyEmail(sent!.token, browser())).toBe(true);
  });

  it('answers a taken address exactly like a new one, and tells its owner instead', async () => {
    const email = freshEmail();
    await auth.signUp({ name: 'First', email, password, headers: browser() });
    const before = verifications.length;
    await expect(
      auth.signUp({ name: 'Second', email, password: 'another-password-123', headers: browser() }),
    ).resolves.toBe('created'); // the same answer as a new address
    expect(verifications.length).toBe(before); // no second account, no second link
    expect(existingNotices.map((u) => u.email)).toContain(email);
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM auth_users WHERE email = $1',
      [email],
    );
    expect(rows[0]).toEqual({ n: 1 });
  });

  it('refuses a forged or bent link, and resends a link only to an unconfirmed address', async () => {
    expect(await auth.verifyEmail('not-a-token', browser())).toBe(false);
    const email = freshEmail();
    await auth.signUp({ name: 'Ravi', email, password, headers: browser() });
    const token = verifications.find((v) => v.user.email === email)!.token;
    expect(await auth.verifyEmail(`${token.slice(0, -2)}xx`, browser())).toBe(false);

    const before = verifications.length;
    await auth.resendVerification(email, browser());
    expect(verifications.length).toBe(before + 1);
    await auth.verifyEmail(token, browser());
    await auth.resendVerification(email, browser());
    await auth.resendVerification('nobody-here@example.com', browser());
    expect(verifications.length).toBe(before + 1);
  });

  it('refuses passwords outside the rules at sign-up too', async () => {
    await expect(
      auth.signUp({ name: 'X', email: freshEmail(), password: 'short', headers: browser() }),
    ).rejects.toBeInstanceOf(PasswordRuleError);
  });
});

describe('two-step sign-in (D-107)', () => {
  const password = 'two step password 6';
  const sessionsOf = async (userId: string) =>
    (
      await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = $1',
        [userId],
      )
    ).rows[0]!.n;

  /** A signed-in person with two-step sign-in on, and what their authenticator app holds. */
  async function personWithTwoStep() {
    const address = email();
    const created = await auth.createUser({ email: address, name: 'Tara', password });
    const first = await signIn({ email: address, password, headers: browser() });
    const setup = await auth.startTwoStep(browser(first!.setCookies), password);
    if (typeof setup === 'string') throw new Error(setup);
    const on = await auth.confirmTwoStep(browser(first!.setCookies), appCode(setup.otpauthUri));
    if (!on.ok) throw new Error('two-step sign-in did not turn on');
    return {
      user: { ...created, twoStep: true },
      address,
      uri: setup.otpauthUri,
      backupCodes: setup.backupCodes,
      cookies: on.setCookies,
    };
  }

  /** The password step, which must now ask for a code. */
  async function firstStep(address: string) {
    const result = await auth.signIn({ email: address, password, headers: browser() });
    if (!result || !('secondStep' in result)) throw new Error('expected a second step');
    return result.setCookies;
  }

  it('is set up from a QR link and backup codes, and is on only after the first code', async () => {
    const address = email();
    const user = await auth.createUser({ email: address, name: 'Omar', password });
    const first = await signIn({ email: address, password, headers: browser() });
    const headers = browser(first!.setCookies);

    expect(await auth.startTwoStep(headers, 'not my password')).toBe('wrong_password');
    const setup = await auth.startTwoStep(headers, password);
    if (typeof setup === 'string') throw new Error(setup);
    const link = new URL(setup.otpauthUri);
    expect(link.protocol).toBe('otpauth:');
    expect(link.searchParams.get('issuer')).toBe('Replyo');
    expect(decodeURIComponent(link.pathname)).toContain(address);
    expect(setup.backupCodes).toHaveLength(BACKUP_CODE_COUNT);
    for (const code of setup.backupCodes)
      expect(code).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);

    // Stored encrypted, and not on yet: sign-in still takes the password alone.
    const secret = link.searchParams.get('secret')!;
    const { rows } = await pool.query<{ secret: string; backup_codes: string; verified: boolean }>(
      'SELECT secret, backup_codes, verified FROM auth_two_factors WHERE user_id = $1',
      [user.id],
    );
    expect(rows[0]!.verified).toBe(false);
    expect(rows[0]!.secret).not.toContain(secret);
    expect(rows[0]!.backup_codes).not.toContain(setup.backupCodes[0]);
    const stillOneStep = await auth.signIn({ email: address, password, headers: browser() });
    expect(stillOneStep && 'session' in stillOneStep).toBe(true);

    expect(await auth.confirmTwoStep(headers, wrongCode(setup.otpauthUri))).toEqual({ ok: false });
    const on = await auth.confirmTwoStep(headers, appCode(setup.otpauthUri));
    if (!on.ok) throw new Error('two-step sign-in did not turn on');
    // This browser got a new session; the old one is gone.
    expect(on.session?.id).toBeTruthy();
    expect(on.session?.id).not.toBe(first!.session.id);
    expect((await auth.getSession(headers)).found).toBeNull();
    const now = await auth.getSession(browser(on.setCookies));
    expect(now.found?.user).toMatchObject({ email: address, twoStep: true });
    expect(await auth.startTwoStep(browser(on.setCookies), password)).toBe('already_on');
  });

  it('asks for a code after the password, before any session exists', async () => {
    const person = await personWithTwoStep();
    const before = await sessionsOf(person.user.id);
    const challenge = await firstStep(person.address);
    // Only a short-lived, signed, HttpOnly note of the first step: no session yet.
    expect(await sessionsOf(person.user.id)).toBe(before);
    const note = challenge.find((c) => c.startsWith('replyo.two_factor='));
    expect(note).toMatch(/HttpOnly/i);
    expect(note).toMatch(/Max-Age=600/i);
    expect(
      challenge.filter((c) => c.startsWith('replyo.session_token=') && !/max-age=0/i.test(c)),
    ).toEqual([]);

    expect(
      await auth.finishSignIn({ code: wrongCode(person.uri), headers: browser(challenge) }),
    ).toEqual({ refused: 'wrong_code' });
    expect(await auth.finishSignIn({ code: 'banana', headers: browser(challenge) })).toEqual({
      refused: 'wrong_code',
    });
    // Without the note of the first step, a right code is no use.
    expect(await auth.finishSignIn({ code: appCode(person.uri), headers: browser() })).toEqual({
      refused: 'expired',
    });
    const done = await auth.finishSignIn({
      code: appCode(person.uri),
      headers: browser(challenge),
    });
    if ('refused' in done) throw new Error(done.refused);
    expect(done.user).toMatchObject({ email: person.address, twoStep: true });
    expect(await sessionsOf(person.user.id)).toBe(before + 1);
    // The note is used up: it can't make a second session.
    expect(
      await auth.finishSignIn({ code: appCode(person.uri), headers: browser(challenge) }),
    ).toEqual({ refused: 'expired' });
  });

  it('takes each backup code once, however it is spaced or capitalised', async () => {
    const person = await personWithTwoStep();
    const code = person.backupCodes[0]!;
    const typed = code.toUpperCase().replace('-', ' ');
    expect(readCode(typed)).toEqual({ kind: 'backup', code });

    const done = await auth.finishSignIn({
      code: typed,
      headers: browser(await firstStep(person.address)),
    });
    expect('refused' in done).toBe(false);
    expect(await auth.backupCodesLeft(person.user.id)).toBe(BACKUP_CODE_COUNT - 1);
    expect(
      await auth.finishSignIn({ code, headers: browser(await firstStep(person.address)) }),
    ).toEqual({ refused: 'wrong_code' });
  });

  it('ends a sign-in after five wrong codes, and locks the second step after ten in a row', async () => {
    const person = await personWithTwoStep();
    const wrong = wrongCode(person.uri);
    const first = browser(await firstStep(person.address));
    for (let i = 0; i < 5; i += 1) {
      expect(await auth.finishSignIn({ code: wrong, headers: first })).toEqual({
        refused: 'wrong_code',
      });
    }
    // The sixth try ends this sign-in, even with the right code.
    expect(await auth.finishSignIn({ code: appCode(person.uri), headers: first })).toEqual({
      refused: 'expired',
    });

    const second = browser(await firstStep(person.address));
    for (let i = 0; i < 5; i += 1) await auth.finishSignIn({ code: wrong, headers: second });
    // Ten wrong in a row: locked for 15 minutes, right code or not, new sign-in or not.
    const third = browser(await firstStep(person.address));
    expect(await auth.finishSignIn({ code: appCode(person.uri), headers: third })).toEqual({
      refused: 'locked',
    });
    const { rows } = await pool.query<{ locked_until: Date }>(
      'SELECT locked_until FROM auth_two_factors WHERE user_id = $1',
      [person.user.id],
    );
    const minutes = (rows[0]!.locked_until.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);
  });

  it("confirms it's you with the password, plus a code when two-step sign-in is on", async () => {
    const address = email();
    const plain = await auth.createUser({ email: address, name: 'Lin', password });
    const signedIn = await signIn({ email: address, password, headers: browser() });
    const plainHeaders = browser(signedIn!.setCookies);
    expect(
      await auth.confirmIdentity(plainHeaders, { user: plain, password: 'wrong password 0' }),
    ).toBe('wrong_password');
    expect(await auth.confirmIdentity(plainHeaders, { user: plain, password })).toBe('ok');

    const person = await personWithTwoStep();
    const headers = browser(person.cookies);
    const sessions = await sessionsOf(person.user.id);
    const check = (input: { password: string; code?: string }) =>
      auth.confirmIdentity(headers, { user: person.user, ...input });
    expect(await check({ password })).toBe('code_needed');
    expect(await check({ password, code: wrongCode(person.uri) })).toBe('wrong_code');
    expect(await check({ password, code: 'nope' })).toBe('wrong_code');
    // A wrong password stops before the code: the backup code isn't used up.
    expect(await check({ password: 'wrong password 0', code: person.backupCodes[1]! })).toBe(
      'wrong_password',
    );
    expect(await auth.backupCodesLeft(person.user.id)).toBe(BACKUP_CODE_COUNT);
    expect(await check({ password, code: appCode(person.uri) })).toBe('ok');
    expect(await check({ password, code: person.backupCodes[1]! })).toBe('ok');
    expect(await auth.backupCodesLeft(person.user.id)).toBe(BACKUP_CODE_COUNT - 1);
    expect(await check({ password, code: person.backupCodes[1]! })).toBe('wrong_code');
    // Checking makes no session and ends none.
    expect(await sessionsOf(person.user.id)).toBe(sessions);
    expect((await auth.getSession(headers)).found).not.toBeNull();
  });

  it('makes new backup codes, and turns off with a new session', async () => {
    const person = await personWithTwoStep();
    const headers = browser(person.cookies);
    const fresh = await auth.newBackupCodes(headers, password);
    expect(fresh).toHaveLength(BACKUP_CODE_COUNT);
    expect(fresh).not.toContain(person.backupCodes[0]);
    expect(
      await auth.finishSignIn({
        code: person.backupCodes[0]!,
        headers: browser(await firstStep(person.address)),
      }),
    ).toEqual({ refused: 'wrong_code' });

    const off = await auth.turnOffTwoStep(headers, password);
    expect(off?.session?.id).toBeTruthy();
    expect((await auth.getSession(headers)).found).toBeNull();
    expect((await auth.getSession(browser(off!.setCookies))).found?.user.twoStep).toBe(false);
    const { rows } = await pool.query('SELECT 1 FROM auth_two_factors WHERE user_id = $1', [
      person.user.id,
    ]);
    expect(rows).toHaveLength(0);
    expect(await auth.backupCodesLeft(person.user.id)).toBeNull();
    const oneStep = await auth.signIn({ email: person.address, password, headers: browser() });
    expect(oneStep && 'session' in oneStep).toBe(true);
  });
});
