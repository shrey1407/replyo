/**
 * Open sign-up (Phase 6, D-106): confirm the address by email, sign in, start an account. The
 * form never says whether an address has an account; a bot check switches on for an address
 * that signs up a lot. Maps to EC-I100 – EC-I103 and T-107.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startDashboard, type DashboardHarness } from './harness.js';

let h: DashboardHarness;
beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

const newEmail = () => `signup-${randomBytes(5).toString('hex')}@example.com`;
const PASSWORD = 'a-long-enough-password';

/** The confirmation link's token from the newest email to this address. */
async function linkTokenFor(email: string, subject: RegExp) {
  await expect
    .poll(() => h.mailer.sent.filter((m) => m.to === email && subject.test(m.subject)).length)
    .toBeGreaterThan(0);
  const message = h.mailer.sent.filter((m) => m.to === email && subject.test(m.subject)).at(-1)!;
  return /#token=([A-Za-z0-9_.-]+)/.exec(message.text)?.[1];
}

describe('open sign-up', () => {
  it('tells the sign-in pages that sign-up confirms by email, and of no local mailbox', async () => {
    const res = await new Client(h.baseUrl).get('/api/session/options');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ confirmEmail: true, mailbox: null });
  });

  it('confirm the email, sign in, start an account, and land in it as its owner', async () => {
    const browser = new Client(h.baseUrl);
    const email = newEmail();
    const signedUp = await browser.post('/api/session/sign-up', {
      name: 'Meera',
      email,
      password: PASSWORD,
    });
    expect(signedUp.status).toBe(202);
    // Not before the address is confirmed: the same "no" as a wrong password.
    expect((await browser.signIn(email, PASSWORD)).status).toBe(401);

    const token = await linkTokenFor(email, /Confirm your email/);
    expect(token).toBeTruthy();
    expect((await browser.post('/api/session/verify-email', { token })).status).toBe(200);
    const signedIn = await browser.signIn(email, PASSWORD);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body).toMatchObject({ accounts: [], account: null });

    const started = await browser.post<{ account: { name: string; role: string } }>(
      '/api/accounts',
      { name: 'Meera Bakes' },
    );
    expect(started.status).toBe(201);
    expect(started.body.account).toMatchObject({ name: 'Meera Bakes', role: 'owner' });
    expect((await browser.get('/api/bots')).status).toBe(200);
    const audit = await browser.get<{ entries: { action: string }[] }>('/api/audit');
    expect(audit.body.entries.map((e) => e.action)).toContain('account.created');
  });

  it('answers a taken address exactly like a new one, and emails its owner (EC-I100)', async () => {
    const email = newEmail();
    const first = new Client(h.baseUrl);
    await first.post('/api/session/sign-up', { name: 'First', email, password: PASSWORD });
    const again = await new Client(h.baseUrl).post('/api/session/sign-up', {
      name: 'Someone else',
      email,
      password: 'another-password-12',
    });
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ ok: true });
    await linkTokenFor(email, /already have a Replyo account/);
  });

  it('refuses a bent link, and sends a new one when asked', async () => {
    const browser = new Client(h.baseUrl);
    const email = newEmail();
    await browser.post('/api/session/sign-up', { name: 'Ravi', email, password: PASSWORD });
    const token = (await linkTokenFor(email, /Confirm your email/))!;
    const bent = await browser.post<{ error: string }>('/api/session/verify-email', {
      token: `${token.slice(0, -3)}abc`,
    });
    expect(bent.status).toBe(400);
    expect(bent.body.error).toBe('invalid_link');
    const before = h.mailer.sent.filter((m) => m.to === email).length;
    expect((await browser.post('/api/session/resend-verification', { email })).status).toBe(202);
    await expect.poll(() => h.mailer.sent.filter((m) => m.to === email).length).toBe(before + 1);
  });

  it('asks for the bot check after a few sign-ups from one address (EC-I101, T-107)', async () => {
    const browser = new Client(h.baseUrl); // one address for all of these
    for (let i = 0; i < 3; i += 1) {
      const ok = await browser.post('/api/session/sign-up', {
        name: 'Bot?',
        email: newEmail(),
        password: PASSWORD,
      });
      expect(ok.status).toBe(202);
    }
    const blocked = await browser.post<{ error: string; siteKey: string }>('/api/session/sign-up', {
      name: 'Bot?',
      email: newEmail(),
      password: PASSWORD,
    });
    expect(blocked.status).toBe(428);
    expect(blocked.body).toMatchObject({
      error: 'bot_check_required',
      siteKey: expect.any(String) as unknown,
    });
    const failed = await browser.post('/api/session/sign-up', {
      name: 'Bot?',
      email: newEmail(),
      password: PASSWORD,
      botCheck: 'fail',
    });
    expect(failed.status).toBe(403);
    const passed = await browser.post('/api/session/sign-up', {
      name: 'Person',
      email: newEmail(),
      password: PASSWORD,
      botCheck: 'pass',
    });
    expect(passed.status).toBe(202);
  });

  it('lets one person start only a few accounts of their own (EC-I102)', async () => {
    const browser = new Client(h.baseUrl);
    const email = newEmail();
    await browser.post('/api/session/sign-up', { name: 'Ana', email, password: PASSWORD });
    await browser.post('/api/session/verify-email', {
      token: await linkTokenFor(email, /Confirm your email/),
    });
    await browser.signIn(email, PASSWORD);
    for (let i = 1; i <= 3; i += 1) {
      expect((await browser.post('/api/accounts', { name: `Shop ${i}` })).status).toBe(201);
    }
    const fourth = await browser.post<{ error: string }>('/api/accounts', { name: 'Shop 4' });
    expect(fourth.status).toBe(409);
    expect(fourth.body.error).toBe('too_many_accounts');
  });
});

describe('sign-up without email confirmation (the default, D-116)', () => {
  let plain: DashboardHarness;
  beforeAll(async () => {
    plain = await startDashboard({ confirmEmail: false });
  });
  afterAll(() => plain.close());

  it('signs the new person in at once, with no email', async () => {
    const browser = new Client(plain.baseUrl);
    const email = newEmail();
    const options = await browser.get('/api/session/options');
    expect(options.body).toEqual({ confirmEmail: false, mailbox: null });
    const signedUp = await browser.post('/api/session/sign-up', {
      name: 'Kavya',
      email,
      password: PASSWORD,
    });
    expect(signedUp.status).toBe(201);
    expect(signedUp.body).toMatchObject({ user: { email }, account: null });
    // The cookie came with the answer: the next request is signed in.
    expect((await browser.get('/api/me')).status).toBe(200);
    expect(plain.mailer.sent.filter((m) => m.to === email)).toHaveLength(0);
    // And the password works on its own later.
    const again = new Client(plain.baseUrl);
    expect((await again.signIn(email, PASSWORD)).status).toBe(200);
  });

  it('says plainly when the address already has an account, and signs no one in', async () => {
    const email = newEmail();
    const first = new Client(plain.baseUrl);
    expect(
      (await first.post('/api/session/sign-up', { name: 'Isha', email, password: PASSWORD }))
        .status,
    ).toBe(201);
    const second = new Client(plain.baseUrl);
    const taken = await second.post('/api/session/sign-up', {
      name: 'Someone else',
      email,
      password: 'a-different-long-password',
    });
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({ error: 'email_taken' });
    expect((await second.get('/api/me')).status).toBe(401);
    expect(plain.mailer.sent.filter((m) => m.to === email)).toHaveLength(0);
  });
});
