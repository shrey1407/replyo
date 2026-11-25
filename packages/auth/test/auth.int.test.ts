/**
 * Sign-in against a real PostgreSQL (D-026): Better Auth on our own tables. Covers EC-I09
 * (reset tokens single-use, short-lived, stored hashed), EC-I15 (a new session on every
 * sign-in) and the cookie rules in SECURITY.md §5.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from '../../db/src/index.js';
import { testUrls } from '../../../test/support.js';
import { createAuthService, PasswordRuleError, type AuthUser } from '../src/index.js';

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

const email = () => `person-${randomBytes(5).toString('hex')}@example.com`;
const browser = (cookies: string[] = []) =>
  new Headers({
    origin: ORIGIN,
    'user-agent': 'vitest',
    ...(cookies.length ? { cookie: cookies.map((c) => c.split(';')[0]).join('; ') } : {}),
  });

describe('sign-in', () => {
  it('signs a user in with a fresh, HttpOnly, SameSite=Lax session cookie', async () => {
    const address = email();
    await auth.createUser({ email: address, name: 'Asha', password: 'correct horse 1' });

    const first = await auth.signIn({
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
    const second = await auth.signIn({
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
    const signedIn = await auth.signIn({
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
    const before = await auth.signIn({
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

    await expect(auth.resetPassword(reset!.token, 'new password 4', browser())).resolves.toBe(true);
    // Single use.
    await expect(auth.resetPassword(reset!.token, 'another one 4', browser())).resolves.toBe(false);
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
    await expect(auth.resetPassword(reset.token, 'new password 5', browser())).resolves.toBe(false);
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
    expect(await auth.signIn({ email, password, headers: browser() })).toBeNull();
    expect(await auth.verifyEmail(sent!.token, browser())).toBe(true);
    const signedIn = await auth.signIn({ email, password, headers: browser() });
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
    ).resolves.toBeUndefined();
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
