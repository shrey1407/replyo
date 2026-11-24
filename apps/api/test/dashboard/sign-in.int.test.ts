/**
 * Signing in to the dashboard, end to end over HTTP: sessions, lockouts, CSRF and Origin
 * checks, password resets, invitations and switching accounts. Maps to EC-I08 – EC-I11,
 * EC-I15, T-10 and T-11.
 */
import { createInvitation } from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startDashboard, type DashboardHarness } from './harness.js';

let h: DashboardHarness;

beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

const tokenFrom = (text: string) => /#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];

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

  it('locks an address after five failures, for a time that grows (EC-I08)', async () => {
    const user = await h.newUser();
    for (let i = 0; i < 5; i += 1) {
      expect((await h.client().signIn(user.email, `wrong-${i}`)).status).toBe(401);
    }
    // Even the right password waits now.
    const locked = await h.client().signIn(user.email, user.password);
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe('locked');
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('counts each attempt before checking it, so a parallel burst gets no extra guesses', async () => {
    const user = await h.newUser();
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => h.client().signIn(user.email, `burst-${i}`)),
    );
    const checked = replies.filter((r) => r.status === 401).length;
    expect(checked).toBeLessThanOrEqual(6); // five free checks, and at most one after a lock
    expect(replies.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(14);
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
    await owner.client.post('/api/team/invitations', { email: address, role: 'admin' });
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
