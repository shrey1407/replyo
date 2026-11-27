/**
 * Signing in to the dashboard, end to end over HTTP: sessions, lockouts, CSRF and Origin
 * checks, password resets, invitations and switching accounts. Maps to EC-I08 – EC-I11,
 * EC-I15, T-10, T-11 and T-77.
 */
import { createInvitation } from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRateLimiter } from '../../src/dashboard/rate-limit.js';
import { Client, startDashboard, type DashboardHarness } from './harness.js';

let h: DashboardHarness;

beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

const tokenFrom = (text: string) => /#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];

/** A browser on another IP than `ip` (each test client picks one at random). */
function clientNotAt(ip: string): Client {
  for (;;) {
    const client = h.client();
    if (client.ip !== ip) return client;
  }
}

/** A sign-in that passes the bot check, as a person (or a bot that solves it) would. */
const signInChecked = (client: Client, email: string, password: string) =>
  client.post('/api/session/sign-in', { email, password, botCheck: 'pass' });

describe('sign-in', () => {
  it('signs in, sets a hidden cookie, and starts in the only account', async () => {
    const tenantId = await h.newAccount('Kurta Corner');
    const owner = await h.member(tenantId, 'owner');
    const me = await owner.client.get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      user: { email: owner.email },
      account: { id: tenantId, name: 'Kurta Corner', role: 'owner' },
    });
    expect(me.body.csrfToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    // No session token in any body: the cookie is the only carrier, and scripts can't read it.
    expect(JSON.stringify(me.body)).not.toMatch(/token":"[A-Za-z0-9]{32}/);
  });

  it('gives one generic answer for a wrong password and an unknown address', async () => {
    const user = await h.newUser();
    const wrong = await h.client().signIn(user.email, 'not-the-password');
    const unknown = await h.client().signIn(`nobody-${h.unique()}@example.com`, user.password);
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.message).toBe('Invalid email or password.');
    expect(unknown.body.message).toBe(wrong.body.message);
  });

  it('locks out the IP that guessed; anyone else shows the bot check and gets in (EC-I08)', async () => {
    const user = await h.newUser();
    const stranger = h.client();
    for (let i = 0; i < 5; i += 1) {
      expect((await stranger.signIn(user.email, `wrong-${i}`)).status).toBe(401);
    }
    // From there even the right password waits now, for a time it doesn't say, bot check or not.
    const locked = await stranger.signIn(user.email, user.password);
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe('locked');
    expect(locked.body.message).toMatch(/try again later/i);
    expect(locked.headers.get('retry-after')).toBeNull();
    expect((await signInChecked(stranger, user.email, user.password)).status).toBe(429);

    // The owner, elsewhere, isn't locked out: they show they're a person, then sign in.
    const owner = clientNotAt(stranger.ip);
    const asked = await owner.signIn(user.email, user.password);
    expect(asked.status).toBe(428);
    expect(asked.body).toMatchObject({
      error: 'bot_check_required',
      siteKey: expect.any(String) as unknown,
    });
    const failed = await owner.post('/api/session/sign-in', {
      email: user.email,
      password: user.password,
      botCheck: 'fail',
    });
    expect(failed.status).toBe(403);
    expect((await signInChecked(owner, user.email, user.password)).status).toBe(200);
  });

  it('counts each attempt before checking it, so a parallel burst gets no extra guesses', async () => {
    // From many IPs at once: five are checked, and the rest are asked for the bot check.
    const user = await h.newUser();
    const spread = await Promise.all(
      Array.from({ length: 20 }, (_, i) => h.client().signIn(user.email, `burst-${i}`)),
    );
    expect(spread.filter((r) => r.status === 401).length).toBeLessThanOrEqual(5);
    expect(spread.filter((r) => r.status === 428).length).toBeGreaterThanOrEqual(15);

    // From one IP that passes every bot check: five free checks, and at most one after a lock.
    const other = await h.newUser();
    const bot = h.client();
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => signInChecked(bot, other.email, `burst-${i}`)),
    );
    expect(replies.filter((r) => r.status === 401).length).toBeLessThanOrEqual(6);
    expect(replies.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(14);
  });

  it('counts no refused try, so asking while locked keeps nothing locked (EC-I08)', async () => {
    // The lock-out on its own, so the test can end a lock without waiting for it.
    const prefix = `test-lockout-${h.unique()}`;
    const limiter = createRateLimiter(h.redis, {
      prefix,
      secret: 'test-lockout-secret-0123456789',
    });
    const email = `guessed-${h.unique()}@example.com`;
    const guesser = `sign-in ${email} 203.0.113.9`;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(await limiter.beginAttempt(guesser, email, false)).toEqual({ allowed: true, attempt });
      await limiter.failedAttempt(guesser, email, attempt);
    }
    const [fails] = await h.redis.keys(`${prefix}:*:fails`);
    const [lock] = await h.redis.keys(`${prefix}:*:lock`);
    await h.redis.expire(fails!, 100);
    // A hundred tries while locked: all refused, none counted, nothing made to last longer.
    for (let i = 0; i < 100; i += 1) {
      expect(await limiter.beginAttempt(guesser, email, false)).toEqual({
        allowed: false,
        reason: 'locked',
      });
    }
    expect(await h.redis.get(fails!)).toBe('5');
    expect(await h.redis.ttl(fails!)).toBeLessThanOrEqual(100);
    expect(await h.redis.ttl(lock!)).toBeLessThanOrEqual(60);

    // The minute ends: the next check is the sixth, and its lock is a minute, not an hour.
    await h.redis.del(lock!);
    expect(await limiter.beginAttempt(guesser, email, false)).toEqual({
      allowed: true,
      attempt: 6,
    });
    expect(await h.redis.ttl(lock!)).toBeLessThanOrEqual(60);
    // Another IP for the same address needs the bot check now, but no wait.
    const elsewhere = `sign-in ${email} 198.51.100.200`;
    expect(await limiter.beginAttempt(elsewhere, email, true)).toEqual({
      allowed: false,
      reason: 'bot_check',
    });
    expect(await limiter.beginAttempt(elsewhere, email, false)).toEqual({
      allowed: true,
      attempt: 1,
    });
  });

  it('treats guesses at the current password like sign-in guesses', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    for (let i = 0; i < 5; i += 1) {
      const wrong = await owner.client.post('/api/password/change', {
        currentPassword: `guess-${i}`,
        newPassword: 'attacker password 1',
      });
      expect(wrong.body.error).toBe('wrong_password');
    }
    const locked = await owner.client.post('/api/password/change', {
      currentPassword: owner.password,
      newPassword: 'attacker password 1',
    });
    expect(locked.status).toBe(429);
  });

  it('starts a new session on every sign-in (EC-I15)', async () => {
    const user = await h.newUser();
    const browser = h.client();
    await browser.signIn(user.email, user.password);
    const first = browser.cookieHeader();
    await browser.signIn(user.email, user.password);
    expect(browser.cookieHeader()).not.toBe(first);
  });

  it('ends a session after 14 days however active it is', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    await h.pool.query(
      "UPDATE auth_sessions SET created_at = now() - interval '15 days' WHERE user_id = $1",
      [owner.userId],
    );
    expect((await owner.client.get('/api/me')).status).toBe(401);
    const { rows } = await h.pool.query('SELECT 1 FROM auth_sessions WHERE user_id = $1', [
      owner.userId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('signs out: the cookie stops working everywhere', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const stolenCopy = owner.client.cookieHeader();
    expect((await owner.client.post('/api/session/sign-out')).status).toBe(200);
    const replay = await fetch(`${h.baseUrl}/api/me`, { headers: { cookie: stolenCopy } });
    expect(replay.status).toBe(401);
  });
});

describe('cross-site requests (T-11)', () => {
  it('refuses changes without the CSRF token, from another origin, or cross-site', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const create = { name: 'Helper', template: 'qa' };

    const noToken = new Client(h.baseUrl);
    owner.client.cookies.forEach((v, k) => noToken.cookies.set(k, v));
    expect((await noToken.post('/api/bots', create)).body.error).toBe('bad_csrf');

    const evil = new Client(h.baseUrl, 'https://evil.example');
    owner.client.cookies.forEach((v, k) => evil.cookies.set(k, v));
    evil.csrf = owner.client.csrf;
    expect((await evil.post('/api/bots', create)).body.error).toBe('bad_origin');

    const crossSite = await owner.client.post('/api/bots', create, {
      'sec-fetch-site': 'cross-site',
    });
    expect(crossSite.body.error).toBe('bad_origin');

    // Reading needs no token; changing with it works.
    expect((await noToken.get('/api/bots')).status).toBe(200);
    expect((await owner.client.post('/api/bots', create)).status).toBe(201);
  });

  it('refuses a sign-in posted from another site', async () => {
    const user = await h.newUser();
    const reply = await new Client(h.baseUrl, 'https://evil.example').signIn(
      user.email,
      user.password,
    );
    expect(reply.status).toBe(403);
  });
});

describe('passwords (EC-I09)', () => {
  it('resets through an emailed link, once, and signs out everywhere', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const before = h.mailer.sent.length;
    expect((await h.client().post('/api/password/forgot', { email: owner.email })).status).toBe(
      200,
    );
    await expect.poll(() => h.mailer.sent.length).toBe(before + 1);
    const email = h.mailer.sent.at(-1)!;
    expect(email.to).toBe(owner.email);
    // The secret is after '#': browsers never send it to a server or in a Referer.
    expect(email.text).toMatch(/\/reset-password#token=/);
    const token = tokenFrom(email.text)!;

    const reset = await h.client().post('/api/password/reset', {
      token,
      password: 'a brand new password',
    });
    expect(reset.status).toBe(200);
    expect(
      (await h.client().post('/api/password/reset', { token, password: 'again again 1' })).body
        .error,
    ).toBe('reset_invalid');
    expect((await owner.client.get('/api/me')).status).toBe(401);
    expect((await h.client().signIn(owner.email, 'a brand new password')).status).toBe(200);
  });

  it('lets the owner straight back in after a reset; a stranger guessing stays locked (EC-I08)', async () => {
    const user = await h.newUser();
    // The owner mistyped five times on the laptop; someone else guessed five times elsewhere.
    const laptop = h.client();
    const stranger = clientNotAt(laptop.ip);
    for (let i = 0; i < 5; i += 1) {
      expect((await signInChecked(laptop, user.email, `mistyped-${i}`)).status).toBe(401);
      expect((await signInChecked(stranger, user.email, `guess-${i}`)).status).toBe(401);
    }
    expect((await laptop.signIn(user.email, user.password)).status).toBe(429);

    const before = h.mailer.sent.length;
    await laptop.post('/api/password/forgot', { email: user.email });
    await expect.poll(() => h.mailer.sent.length).toBe(before + 1);
    const token = tokenFrom(h.mailer.sent.at(-1)!.text)!;
    expect(
      (await laptop.post('/api/password/reset', { token, password: 'fresh start 123' })).status,
    ).toBe(200);
    // No lock, no bot check for the owner now; the stranger still waits.
    expect((await laptop.signIn(user.email, 'fresh start 123')).status).toBe(200);
    expect((await signInChecked(stranger, user.email, 'fresh start 123')).status).toBe(429);
  });

  it('answers the same for unknown addresses, and sends nothing', async () => {
    const before = h.mailer.sent.length;
    const reply = await h.client().post('/api/password/forgot', {
      email: `nobody-${h.unique()}@example.com`,
    });
    expect(reply.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.mailer.sent.length).toBe(before);
  });

  it('changes a password with the current one', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const wrong = await owner.client.post('/api/password/change', {
      currentPassword: 'nope',
      newPassword: 'whatever whatever',
    });
    expect(wrong.body.error).toBe('wrong_password');
    const short = await owner.client.post('/api/password/change', {
      currentPassword: owner.password,
      newPassword: 'short',
    });
    expect(short.body.error).toBe('weak_password');
    const before = owner.client.csrf;
    const ok = await owner.client.post('/api/password/change', {
      currentPassword: owner.password,
      newPassword: 'a much longer password',
    });
    expect(ok.status).toBe(200);
    // A new session in the same account, with a new CSRF token that works at once.
    expect(ok.body).toMatchObject({ account: { id: tenantId, role: 'owner' } });
    expect(ok.body.csrfToken).not.toBe(before);
    owner.client.csrf = ok.body.csrfToken as string;
    expect((await owner.client.post('/api/bots', { name: 'After', template: 'qa' })).status).toBe(
      201,
    );
  });
});

describe('invitations (EC-I10)', () => {
  it('lets a new person join with the emailed link, once', async () => {
    const tenantId = await h.newAccount('Clinic Co');
    const owner = await h.member(tenantId, 'owner');
    const address = `new-${h.unique()}@example.com`;
    const sent = await owner.client.post('/api/team/invitations', {
      email: address,
      role: 'admin',
      confirm: { password: owner.password },
    });
    expect(sent.status).toBe(201);
    const email = h.mailer.sent.at(-1)!;
    expect(email.to).toBe(address);
    expect(email.subject).toContain('Clinic Co');
    const token = tokenFrom(email.text)!;
    // Only a hash of the link's secret is stored.
    const [stored] = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.invitations).where(eq(schema.invitations.email, address)),
    );
    expect(stored!.tokenHash.toString('base64url')).not.toBe(token);

    const visitor = h.client();
    const lookup = await visitor.post('/api/invitations/lookup', { token });
    expect(lookup.body).toMatchObject({
      accountName: 'Clinic Co',
      email: address,
      role: 'admin',
      state: 'open',
      hasLogin: false,
    });
    const joined = await visitor.post('/api/invitations/accept', {
      token,
      name: 'Dr Nita',
      password: 'a safe password here',
    });
    expect(joined.status).toBe(200);
    expect(joined.body).toMatchObject({ account: { id: tenantId, role: 'admin' } });
    visitor.csrf = joined.body.csrfToken as string;
    expect((await visitor.get('/api/bots')).status).toBe(200);

    const again = await h.client().post('/api/invitations/accept', {
      token,
      name: 'Someone',
      password: 'another password',
    });
    expect(again.body.error).toBe('invitation_invalid');

    const audit = await owner.client.get<{ entries: { action: string }[] }>('/api/audit');
    expect(audit.body.entries.map((e) => e.action)).toEqual(
      expect.arrayContaining(['member.invited', 'member.joined']),
    );
  });

  it('is bound to the invited address: a forwarded link is no use to someone else', async () => {
    const tenantId = await h.newAccount();
    const { token } = await createInvitation(h.db, {
      tenantId,
      email: `invited-${h.unique()}@example.com`,
      role: 'agent',
      invitedBy: null,
    });
    // Someone else, signed in with their own login, opens the forwarded link.
    const other = await h.newUser();
    const stranger = h.client();
    await stranger.signIn(other.email, other.password);
    const reply = await stranger.post('/api/invitations/accept', { token });
    expect(reply.status).toBe(403);
    expect(reply.body.error).toBe('email_mismatch');
  });

  it('asks someone who already has a login to sign in first', async () => {
    const existing = await h.newUser();
    const tenantId = await h.newAccount('Second Shop');
    const { token } = await createInvitation(h.db, {
      tenantId,
      email: existing.email,
      role: 'agent',
      invitedBy: null,
    });
    const anonymous = await h.client().post('/api/invitations/accept', {
      token,
      name: 'Hijack',
      password: 'trying to take over',
    });
    expect(anonymous.body.error).toBe('sign_in_required');

    const browser = h.client();
    await browser.signIn(existing.email, existing.password);
    const accepted = await browser.post('/api/invitations/accept', { token });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ account: { id: tenantId, role: 'agent' } });
  });

  it('refuses expired and malformed links', async () => {
    const tenantId = await h.newAccount();
    const { invitation, token } = await createInvitation(h.db, {
      tenantId,
      email: `late-${h.unique()}@example.com`,
      role: 'agent',
      invitedBy: null,
    });
    await withTenant(h.db, tenantId, (tx) =>
      tx
        .update(schema.invitations)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(schema.invitations.id, invitation.id)),
    );
    const late = await h.client().post('/api/invitations/accept', {
      token,
      name: 'Late',
      password: 'too late for this',
    });
    expect(late.body.error).toBe('invitation_invalid');
    expect(
      (await h.client().post('/api/invitations/lookup', { token: 'x'.repeat(43) })).status,
    ).toBe(404);
  });
});

describe('inviting again (EC-I73, EC-I74)', () => {
  it('replaces an open invitation, and refuses someone already in the account', async () => {
    const tenantId = await h.newAccount('Again Shop');
    const owner = await h.member(tenantId, 'owner');
    const address = `twice-${h.unique()}@example.com`;
    await owner.client.post('/api/team/invitations', { email: address, role: 'agent' });
    const first = tokenFrom(h.mailer.sent.at(-1)!.text)!;
    await owner.client.post('/api/team/invitations', {
      email: address,
      role: 'admin',
      confirm: { password: owner.password },
    });
    const second = tokenFrom(h.mailer.sent.at(-1)!.text)!;
    expect((await h.client().post('/api/invitations/lookup', { token: first })).body.state).toBe(
      'revoked',
    );
    expect(
      (await h.client().post('/api/invitations/lookup', { token: second })).body,
    ).toMatchObject({ state: 'open', role: 'admin' });
    const team = await owner.client.get<{ invitations: unknown[] }>('/api/team');
    expect(team.body.invitations).toHaveLength(1);

    const already = await owner.client.post('/api/team/invitations', {
      email: owner.email,
      role: 'agent',
    });
    expect(already.status).toBe(409);
    expect(already.body.error).toBe('already_member');
  });
});

describe('emails anyone can make Replyo send (T-77)', () => {
  /** Emails to an address whose subject matches, once the unawaited ones have had time. */
  async function settledCount(email: string, subject: RegExp, expected: number) {
    const count = () =>
      h.mailer.sent.filter((m) => m.to === email && subject.test(m.subject)).length;
    await expect.poll(count).toBe(expected);
    await new Promise((resolve) => setTimeout(resolve, 200));
    return count();
  }

  it('tells an owner "you already have an account" three times an hour at most', async () => {
    const user = await h.newUser();
    for (let i = 0; i < 5; i += 1) {
      const reply = await h.client().post('/api/session/sign-up', {
        name: 'Someone else',
        email: user.email,
        password: 'another-password-1',
        botCheck: 'pass',
      });
      // The same answer every time, sent or not: nothing to learn from it.
      expect(reply.status).toBe(202);
      expect(reply.body).toEqual({ ok: true });
    }
    expect(await settledCount(user.email, /already have a Replyo account/, 3)).toBe(3);
  });

  it('sends a confirmation link three times an hour at most, however it is asked for', async () => {
    const email = `unconfirmed-${h.unique()}@example.com`;
    const password = 'a-long-enough-password';
    await h
      .client()
      .post('/api/session/sign-up', { name: 'Ana', email, password, botCheck: 'pass' });
    // Signing in before confirming sends a fresh link (D-106); so does "send it again".
    for (let i = 0; i < 3; i += 1) {
      expect((await h.client().signIn(email, password)).status).toBe(401);
    }
    expect((await h.client().post('/api/session/resend-verification', { email })).status).toBe(202);
    expect(await settledCount(email, /Confirm your email/, 3)).toBe(3);
  });

  it('emails an address three invitations an hour at most, whichever accounts send them', async () => {
    const address = `popular-${h.unique()}@example.com`;
    const one = await h.member(await h.newAccount('Shop One'), 'owner');
    const two = await h.member(await h.newAccount('Shop Two'), 'owner');
    for (const owner of [one, one, two, two]) {
      const invited = await owner.client.post('/api/team/invitations', {
        email: address,
        role: 'agent',
      });
      // Saved, and answered the same, emailed or not.
      expect(invited.status).toBe(201);
    }
    expect(h.mailer.sent.filter((m) => m.to === address)).toHaveLength(3);
    const team = await two.client.get<{ invitations: { email: string }[] }>('/api/team');
    expect(team.body.invitations.map((i) => i.email)).toContain(address);
  });
});

describe('one person, two accounts (EC-I11)', () => {
  it('asks which account, then works only in the chosen one', async () => {
    const shop = await h.newAccount('Shop A');
    const agency = await h.newAccount('Shop B');
    const user = await h.newUser('Agency Person');
    const { addMember } = await import('@replyo/core');
    await withTenant(h.db, shop, (tx) => addMember(tx, shop, user.userId, 'owner'));
    await withTenant(h.db, agency, (tx) => addMember(tx, agency, user.userId, 'agent'));

    const browser = h.client();
    const signedIn = await browser.signIn(user.email, user.password);
    expect(signedIn.body.account).toBeNull();
    expect(signedIn.body.accounts).toHaveLength(2);
    expect((await browser.get('/api/bots')).body.error).toBe('no_account');

    const chosen = await browser.post('/api/me/account', { accountId: agency });
    expect(chosen.body).toMatchObject({ account: { id: agency, role: 'agent' } });
    // An agent there: no creating bots.
    expect((await browser.post('/api/bots', { name: 'X', template: 'qa' })).status).toBe(403);

    await browser.post('/api/me/account', { accountId: shop });
    expect((await browser.post('/api/bots', { name: 'Mine', template: 'qa' })).status).toBe(201);

    const elsewhere = await h.newAccount('Not Mine');
    expect((await browser.post('/api/me/account', { accountId: elsewhere })).status).toBe(404);
  });
});
