/**
 * The owner's end of an account through the dashboard's API (Phase 6, D-108): export
 * everything, delete the account (30 days to change your mind), keep it after all. Owners only,
 * after confirming it's them; every owner is emailed. Maps to EC-I109 – EC-I113 and T-110.
 */
import { resolveBotHandle } from '@replyo/core';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

let h: DashboardHarness;
beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

const subjectsTo = (email: string) =>
  h.mailer.sent.filter((m) => m.to === email).map((m) => m.subject);

/** The download as the browser gets it: bytes, not text. */
async function download(member: TestMember, body: unknown) {
  const res = await fetch(`${h.baseUrl}/api/account/export`, {
    method: 'POST',
    headers: {
      origin: member.client.origin,
      'x-forwarded-for': member.client.ip,
      cookie: member.client.cookieHeader(),
      'x-csrf-token': member.client.csrf ?? '',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
}

describe('export everything', () => {
  it('is for owners who confirm it is them: a ZIP, every owner told, the audit log says who', async () => {
    const shop = await h.newAccount('Zip & Co Shop');
    const owner = await h.member(shop, 'owner', 'Rhea');
    const partner = await h.member(shop, 'owner', 'Kabir');
    const admin = await h.member(shop, 'admin');
    expect((await owner.client.post('/api/bots', { name: 'Zippy', template: 'qa' })).status).toBe(
      201,
    );

    const notAllowed = await admin.client.post('/api/account/export', {
      confirm: { password: admin.password },
    });
    expect(notAllowed.status).toBe(403);
    expect((await owner.client.post('/api/account/export', {})).body.error).toBe('invalid_input');
    expect(
      (await owner.client.post('/api/account/export', { confirm: { password: 'not it, no' } })).body
        .error,
    ).toBe('wrong_password');

    const { res, bytes } = await download(owner, { confirm: { password: owner.password } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="replyo-zip-co-shop-\d{4}-\d\d-\d\d\.zip"$/,
    );
    const files = unzipSync(bytes);
    const bots = strFromU8(files['bots.jsonl']!);
    expect(bots).toContain('"name":"Zippy"');
    const team = JSON.parse(strFromU8(files['account.json']!)) as { team: { name: string }[] };
    expect(team.team.map((m) => m.name).sort()).toEqual(['Kabir', 'Rhea', 'admin person']);

    const audit = await owner.client.get<{
      entries: { action: string; actor: { name: string } }[];
    }>('/api/audit');
    expect(audit.body.entries.find((e) => e.action === 'account.exported')?.actor.name).toBe(
      'Rhea',
    );
    for (const person of [owner, partner]) {
      await expect
        .poll(() => subjectsTo(person.email))
        .toContain('Everything in Zip & Co Shop was exported');
    }
    expect(subjectsTo(admin.email)).toEqual([]);
  });
});

describe('deleting the account', () => {
  it("takes the account's name and a confirmation; its bots stop; keeping it undoes it", async () => {
    const shop = await h.newAccount('Closing Time');
    const owner = await h.member(shop, 'owner', 'Mira');
    const admin = await h.member(shop, 'admin');
    const bot = await owner.client.post<{ handle: string }>('/api/bots', {
      name: 'Last Orders',
      template: 'qa',
    });
    // A new bot is a draft until it goes live; whatever it was, it is that again once kept.
    const before = (await resolveBotHandle(h.pool, bot.body.handle))?.status;
    expect(before).toBe('draft');
    const close = (accountName: string, password = owner.password) =>
      owner.client.post<{ closesAt?: string; error?: string }>('/api/account/close', {
        accountName,
        confirm: { password },
      });

    expect(
      (
        await admin.client.post('/api/account/close', {
          accountName: 'Closing Time',
          confirm: { password: admin.password },
        })
      ).status,
    ).toBe(403);
    expect((await close('Closing')).body.error).toBe('name_mismatch');
    expect((await close('closing time', 'wrong password here')).body.error).toBe('wrong_password');

    const closed = await close('  closing time ');
    expect(closed.status).toBe(200);
    const days = (new Date(closed.body.closesAt!).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(30);
    // Every page knows: the account carries its date, and its bots answer no one.
    const me = await owner.client.get<{ account: { closesAt: string | null; status: string } }>(
      '/api/me',
    );
    expect(me.body.account).toMatchObject({ closesAt: closed.body.closesAt, status: 'active' });
    expect((await resolveBotHandle(h.pool, bot.body.handle))?.status).toBe('paused');
    await expect
      .poll(() => subjectsTo(owner.email).join('\n'))
      .toMatch(/^Closing Time will be deleted on /m);

    expect((await admin.client.post('/api/account/keep')).status).toBe(403);
    expect((await owner.client.post('/api/account/keep')).status).toBe(200);
    expect((await owner.client.post('/api/account/keep')).body.error).toBe('not_closing');
    const after = await owner.client.get<{ closesAt: string | null; status: string }>(
      '/api/account/state',
    );
    expect(after.body).toMatchObject({ closesAt: null, status: 'active' });
    expect((await resolveBotHandle(h.pool, bot.body.handle))?.status).toBe(before);
    await expect.poll(() => subjectsTo(owner.email)).toContain('Closing Time will not be deleted');

    const audit = await owner.client.get<{ entries: { action: string }[] }>('/api/audit');
    expect(audit.body.entries.map((e) => e.action)).toEqual(
      expect.arrayContaining(['account.close_scheduled', 'account.kept']),
    );
  });
});
