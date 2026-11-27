/**
 * Two-step sign-in and "confirm it's you" through the dashboard's API (Phase 6, D-107): set it
 * up with an authenticator app, sign in with a code or a backup code, turn it off. Dangerous
 * actions ask for the password again, plus a code when two-step sign-in is on. Maps to
 * EC-I104 – EC-I108 and T-108, T-109.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appCode, wrongCode } from '../../../../test/authenticator.js';
import { Client, startDashboard, type DashboardHarness } from './harness.js';

let h: DashboardHarness;
beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

interface MeBody {
  user: { email: string; twoStep: boolean };
  csrfToken: string;
}

/** A signed-in person (no account needed: two-step sign-in belongs to the person). */
async function signedInPerson() {
  const person = await h.newUser('Tara');
  const browser = new Client(h.baseUrl);
  const reply = await browser.signIn(person.email, person.password);
  if (reply.status !== 200) throw new Error(`sign-in failed: ${JSON.stringify(reply.body)}`);
  return { ...person, browser };
}

/** The same, with two-step sign-in turned on through the API. */
async function personWithTwoStep() {
  const person = await signedInPerson();
  const setup = await person.browser.post<{ otpauthUri: string; backupCodes: string[] }>(
    '/api/me/two-step/start',
    { password: person.password },
  );
  const on = await person.browser.post<MeBody>('/api/me/two-step/confirm', {
    code: appCode(setup.body.otpauthUri),
  });
  if (on.status !== 200) throw new Error(`turning on failed: ${JSON.stringify(on.body)}`);
  person.browser.csrf = on.body.csrfToken;
  return { ...person, uri: setup.body.otpauthUri, backupCodes: setup.body.backupCodes };
}

const subjectsTo = (email: string) =>
  h.mailer.sent.filter((m) => m.to === email).map((m) => m.subject);

describe('setting up two-step sign-in', () => {
  it('turns on with the first code from the app, in a new session, and says so by email', async () => {
    const person = await signedInPerson();
    const { browser } = person;
    expect((await browser.get<MeBody>('/api/me')).body.user.twoStep).toBe(false);
    expect((await browser.get('/api/me/two-step')).body).toEqual({
      on: false,
      backupCodesLeft: null,
    });

    const wrong = await browser.post('/api/me/two-step/start', { password: 'not it at all' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('wrong_password');
    const setup = await browser.post<{ otpauthUri: string; backupCodes: string[] }>(
      '/api/me/two-step/start',
      { password: person.password },
    );
    expect(setup.status).toBe(200);
    // The secret and the backup codes are shown once, and never cached on the way (T-108).
    expect(setup.headers.get('cache-control')).toBe('no-store');
    expect(setup.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/Replyo:/);
    expect(setup.body.backupCodes).toHaveLength(10);

    const bad = await browser.post('/api/me/two-step/confirm', {
      code: wrongCode(setup.body.otpauthUri),
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('wrong_code');

    const oldCsrf = browser.csrf;
    const on = await browser.post<MeBody>('/api/me/two-step/confirm', {
      code: appCode(setup.body.otpauthUri),
    });
    expect(on.status).toBe(200);
    expect(on.body.user.twoStep).toBe(true);
    // A new session: a new CSRF token, and the old one no longer works.
    expect(on.body.csrfToken).not.toBe(oldCsrf);
    expect(
      (await browser.post('/api/me/two-step/start', { password: person.password })).status,
    ).toBe(403);
    browser.csrf = on.body.csrfToken;
    expect((await browser.get('/api/me/two-step')).body).toEqual({ on: true, backupCodesLeft: 10 });
    await expect.poll(() => subjectsTo(person.email)).toContain('Two-step sign-in is on');
    const again = await browser.post('/api/me/two-step/start', { password: person.password });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('already_on');
  });
});

describe('signing in with two-step sign-in on', () => {
  it('asks for a code after the password; no session until the code is right', async () => {
    const person = await personWithTwoStep();
    const laptop = new Client(h.baseUrl);
    const first = await laptop.signIn(person.email, person.password);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ secondStep: true });
    expect((await laptop.get('/api/me')).status).toBe(401);

    const wrong = await laptop.post('/api/session/sign-in/code', { code: wrongCode(person.uri) });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('wrong_code');
    const right = await laptop.post<MeBody>('/api/session/sign-in/code', {
      code: appCode(person.uri),
    });
    expect(right.status).toBe(200);
    expect(right.body.user).toMatchObject({ email: person.email, twoStep: true });
    expect((await laptop.get('/api/me')).status).toBe(200);
  });

  it('takes a backup code once, and a code alone is no use without the password first', async () => {
    const person = await personWithTwoStep();
    const stranger = new Client(h.baseUrl);
    const alone = await stranger.post('/api/session/sign-in/code', { code: appCode(person.uri) });
    expect(alone.status).toBe(400);
    expect(alone.body.error).toBe('second_step_expired');

    const phone = new Client(h.baseUrl);
    await phone.signIn(person.email, person.password);
    const code = person.backupCodes[0]!;
    expect(
      (await phone.post('/api/session/sign-in/code', { code: code.toUpperCase() })).status,
    ).toBe(200);
    const tablet = new Client(h.baseUrl);
    await tablet.signIn(person.email, person.password);
    const reused = await tablet.post('/api/session/sign-in/code', { code });
    expect(reused.status).toBe(400);
    expect(reused.body.error).toBe('wrong_code');
    expect((await person.browser.get('/api/me/two-step')).body).toEqual({
      on: true,
      backupCodesLeft: 9,
    });
  });
});

describe("confirm it's you (dangerous actions)", () => {
  it('turning two-step sign-in off needs the password and a code', async () => {
    const person = await personWithTwoStep();
    const { browser } = person;
    const turnOff = (confirm: Record<string, string>) =>
      browser.post<MeBody & { error?: string }>('/api/me/two-step/turn-off', { confirm });

    expect((await browser.post('/api/me/two-step/turn-off', {})).status).toBe(400);
    expect((await turnOff({ password: person.password })).body.error).toBe('code_needed');
    expect(
      (await turnOff({ password: person.password, code: wrongCode(person.uri) })).body.error,
    ).toBe('wrong_code');
    expect(
      (await turnOff({ password: 'not my password', code: appCode(person.uri) })).body.error,
    ).toBe('wrong_password');

    const off = await turnOff({ password: person.password, code: appCode(person.uri) });
    expect(off.status).toBe(200);
    expect(off.body.user.twoStep).toBe(false);
    browser.csrf = off.body.csrfToken;
    await expect.poll(() => subjectsTo(person.email)).toContain('Two-step sign-in was turned off');
    const again = await browser.post('/api/me/two-step/backup-codes', {
      confirm: { password: person.password },
    });
    expect(again.status).toBe(409);
    // Sign-in is one step again.
    const next = await new Client(h.baseUrl).signIn(person.email, person.password);
    expect(next.body.csrfToken).toBeTruthy();
  });

  it('new backup codes need confirming, and the old ones stop working', async () => {
    const person = await personWithTwoStep();
    const fresh = await person.browser.post<{ backupCodes: string[] }>(
      '/api/me/two-step/backup-codes',
      { confirm: { password: person.password, code: person.backupCodes[0]! } },
    );
    expect(fresh.status).toBe(200);
    expect(fresh.body.backupCodes).toHaveLength(10);
    const laptop = new Client(h.baseUrl);
    await laptop.signIn(person.email, person.password);
    const old = await laptop.post('/api/session/sign-in/code', { code: person.backupCodes[1]! });
    expect(old.body.error).toBe('wrong_code');
    expect(
      (await laptop.post('/api/session/sign-in/code', { code: fresh.body.backupCodes[0]! })).status,
    ).toBe(200);
  });

  it('counts wrong passwords like sign-in does: five, then a lock (EC-I08)', async () => {
    const person = await personWithTwoStep();
    for (let i = 0; i < 5; i += 1) {
      const reply = await person.browser.post('/api/me/two-step/turn-off', {
        confirm: { password: `wrong password ${i}`, code: appCode(person.uri) },
      });
      expect(reply.body.error).toBe('wrong_password');
    }
    const locked = await person.browser.post('/api/me/two-step/turn-off', {
      confirm: { password: person.password, code: appCode(person.uri) },
    });
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe('locked');
    // The misses count at sign-in too: signing in with that address now needs the bot check.
    expect((await new Client(h.baseUrl).signIn(person.email, person.password)).status).toBe(428);
  });

  it('allows ten codes an hour per person while signed in (T-109)', async () => {
    const person = await personWithTwoStep();
    const wrong = wrongCode(person.uri);
    for (let i = 0; i < 10; i += 1) {
      const reply = await person.browser.post('/api/me/two-step/backup-codes', {
        confirm: { password: person.password, code: wrong },
      });
      expect(reply.body.error).toBe('wrong_code');
    }
    const limited = await person.browser.post('/api/me/two-step/backup-codes', {
      confirm: { password: person.password, code: appCode(person.uri) },
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('rate_limited');
  });
});

describe('making someone an owner or an admin (D-107)', () => {
  it("needs the owner to confirm it's them, by invitation or by a role change", async () => {
    const shop = await h.newAccount('Keys Shop');
    const owner = await h.member(shop, 'owner');
    const helper = await h.member(shop, 'agent');
    const invite = (confirm?: Record<string, string>) =>
      owner.client.post('/api/team/invitations', {
        email: `partner-${h.unique()}@example.com`,
        role: 'owner',
        ...(confirm ? { confirm } : {}),
      });
    expect((await invite()).body.error).toBe('confirm_needed');
    expect((await invite({ password: 'not the password' })).body.error).toBe('wrong_password');
    expect((await invite({ password: owner.password })).status).toBe(201);
    // Agents still need no password.
    expect(
      (
        await owner.client.post('/api/team/invitations', {
          email: `helper-${h.unique()}@example.com`,
          role: 'agent',
        })
      ).status,
    ).toBe(201);

    const promote = (confirm?: Record<string, string>) =>
      owner.client.patch(`/api/team/members/${helper.userId}`, {
        role: 'owner',
        ...(confirm ? { confirm } : {}),
      });
    expect((await promote()).body.error).toBe('confirm_needed');
    const promoted = await promote({ password: owner.password });
    expect(promoted.status).toBe(200);
    expect(promoted.body.role).toBe('owner');
  });

  it('asks the same before anyone becomes an admin, but not to step someone down', async () => {
    const shop = await h.newAccount('Deputy Shop');
    const owner = await h.member(shop, 'owner');
    const partner = await h.member(shop, 'owner');
    const admin = await h.member(shop, 'admin');
    const helper = await h.member(shop, 'agent');
    // Admins can make admins too: a stolen admin session can't add one of its own either.
    const invite = (confirm?: Record<string, string>) =>
      admin.client.post('/api/team/invitations', {
        email: `deputy-${h.unique()}@example.com`,
        role: 'admin',
        ...(confirm ? { confirm } : {}),
      });
    const asked = await invite();
    expect(asked.body).toMatchObject({ error: 'confirm_needed' });
    expect(String(asked.body.message)).toContain('an admin');
    expect((await invite({ password: 'not the password' })).body.error).toBe('wrong_password');
    expect((await invite({ password: admin.password })).status).toBe(201);

    const promote = (confirm?: Record<string, string>) =>
      owner.client.patch(`/api/team/members/${helper.userId}`, {
        role: 'admin',
        ...(confirm ? { confirm } : {}),
      });
    expect((await promote()).body.error).toBe('confirm_needed');
    expect((await promote({ password: owner.password })).body.role).toBe('admin');
    // Stepping down gives nothing away: no password.
    const down = await owner.client.patch(`/api/team/members/${partner.userId}`, { role: 'admin' });
    expect(down.body.role).toBe('admin');
    const agent = await owner.client.patch(`/api/team/members/${helper.userId}`, { role: 'agent' });
    expect(agent.body.role).toBe('agent');
  });
});
