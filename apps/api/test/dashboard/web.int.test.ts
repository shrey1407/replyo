/**
 * Publishing a bot on the web from the dashboard (Phase 4, on Phase 3's kit and keys): the web
 * chat on or off, allowed websites, API keys, the identity secret, the script tag's install
 * check and the builder's test chat. Maps to EC-R01, EC-R02, T-42 and T-60.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSafeFetcher, webChat } from '@replyo/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findBubble } from '../../src/dashboard/routes/web.js';
import { ORIGIN, startDashboard, type DashboardHarness, type TestMember } from './harness.js';

let h: DashboardHarness;
let tenantId: string;
let owner: TestMember;
let admin: TestMember;
let agent: TestMember;
let site: Server;
let siteUrl: string;
let page = '';

const API = 'http://127.0.0.1:3201';

beforeAll(async () => {
  // Someone's website, for the install check.
  site = await new Promise<Server>((resolve) => {
    const s = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(page);
    }).listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (site.address() as AddressInfo).port;
  siteUrl = `http://127.0.0.1:${port}/shop`;
  h = await startDashboard({
    fetcher: createSafeFetcher({ allowAddress: () => true, allowPorts: [port] }),
  });
  tenantId = await h.newAccount('Web Shop');
  owner = await h.member(tenantId, 'owner');
  admin = await h.member(tenantId, 'admin');
  agent = await h.member(tenantId, 'agent');
});
afterAll(async () => {
  await h.close();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});

interface WebView {
  enabled: boolean;
  allowedOrigins: string[];
  linkUrl: string;
  keys: { id: string; kind: string; label: string }[];
  identitySecrets: { id: string; current: boolean }[];
}

const newBot = async () =>
  (
    await owner.client.post<{ id: string; handle: string }>('/api/bots', {
      name: 'Kurta Corner',
      template: 'qa',
    })
  ).body;

describe('publishing on the web', () => {
  it('shows the link, QR code and bubble address; owners switch it and choose websites', async () => {
    const bot = await newBot();
    const web = await owner.client.get<WebView>(`/api/bots/${bot.id}/web`);
    expect(web.status).toBe(200);
    expect(web.body).toMatchObject({
      enabled: true,
      allowedOrigins: [],
      apiUrl: API,
      bubbleUrl: `${API}/v1/bubble.js`,
      linkUrl: `${API}/c/${bot.handle}`,
      qrUrl: `${API}/c/${bot.handle}/qr.svg`,
      keys: [],
      identitySecrets: [],
    });
    // Everyone in the account can look; only owners change where the bot chats.
    expect((await agent.client.get(`/api/bots/${bot.id}/web`)).status).toBe(200);
    expect((await admin.client.patch(`/api/bots/${bot.id}/web`, { enabled: false })).status).toBe(
      403,
    );
    const changed = await owner.client.patch<WebView>(`/api/bots/${bot.id}/web`, {
      enabled: false,
      addOrigins: ['https://Shop.Example/'],
    });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      enabled: false,
      allowedOrigins: ['https://shop.example'],
    });
    // An origin that could smuggle in a header (T-60) changes nothing.
    const bad = await owner.client.patch<{ error: string }>(`/api/bots/${bot.id}/web`, {
      addOrigins: ['https://ok.example', 'https://a.example; script-src *'],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_origin');
    expect(
      (await owner.client.get<WebView>(`/api/bots/${bot.id}/web`)).body.allowedOrigins,
    ).toEqual(['https://shop.example']);
  });

  it('makes keys, shows a secret key only once, and revokes them (EC-R01, T-42)', async () => {
    const bot = await newBot();
    const secret = await owner.client.post<{ key: string; info: { id: string } }>(
      `/api/bots/${bot.id}/keys`,
      { kind: 'secret', name: 'Our server' },
    );
    expect(secret.status).toBe(201);
    expect(secret.body.key).toMatch(/^sk_/);
    const publishable = await owner.client.post<{ key: string; info: { id: string } }>(
      `/api/bots/${bot.id}/keys`,
      { kind: 'publishable' },
    );
    expect(publishable.body.key).toMatch(/^pk_/);
    const listed = await owner.client.get<WebView>(`/api/bots/${bot.id}/web`);
    expect(JSON.stringify(listed.body)).not.toContain(secret.body.key);
    expect(listed.body.keys.map((k) => k.kind).sort()).toEqual(['publishable', 'secret']);
    // Admins can't: a key puts the bot on someone's site (owners only, like channels).
    expect((await admin.client.post(`/api/bots/${bot.id}/keys`, { kind: 'secret' })).status).toBe(
      403,
    );
    // A key of one bot can't be revoked through another.
    const other = await newBot();
    expect(
      (await owner.client.delete(`/api/bots/${other.id}/keys/${publishable.body.info.id}`)).status,
    ).toBe(404);
    expect(
      (await owner.client.delete(`/api/bots/${bot.id}/keys/${secret.body.info.id}`)).status,
    ).toBe(200);
    expect((await owner.client.get<WebView>(`/api/bots/${bot.id}/web`)).body.keys).toHaveLength(1);
    const audit = await owner.client.get<{ entries: { action: string }[] }>('/api/audit');
    expect(audit.body.entries.map((e) => e.action)).toEqual(
      expect.arrayContaining(['api_key.created', 'api_key.revoked', 'web.updated']),
    );
  });

  it('makes a new identity secret, shown once, while the old one keeps working a while', async () => {
    const bot = await newBot();
    const first = await owner.client.post<{ secret: string }>(
      `/api/bots/${bot.id}/identity-secret`,
      {},
    );
    expect(first.status).toBe(201);
    expect(first.body.secret).toMatch(/^idsec_/);
    await owner.client.post(`/api/bots/${bot.id}/identity-secret`, {});
    const web = await owner.client.get<WebView>(`/api/bots/${bot.id}/web`);
    expect(web.body.identitySecrets.map((s) => s.current)).toEqual([true, false]);
    expect(JSON.stringify(web.body)).not.toContain(first.body.secret);
  });

  it("checks a page for the script tag: missing, someone else's key, not allowed, installed", async () => {
    const bot = await newBot();
    const { body: key } = await owner.client.post<{ key: string }>(`/api/bots/${bot.id}/keys`, {
      kind: 'publishable',
    });
    const check = async () =>
      (
        await owner.client.post<{ status: string; origin?: string }>(
          `/api/bots/${bot.id}/web/check`,
          { url: siteUrl },
        )
      ).body;
    page = '<html><body><h1>Our shop</h1></body></html>';
    expect(await check()).toMatchObject({ status: 'missing' });
    page = `<script src="${API}/v1/bubble.js" data-key="pk_${'z'.repeat(32)}" async></script>`;
    expect(await check()).toMatchObject({ status: 'wrong_key' });
    page = `<p>Hi</p><script async src='${API}/v1/bubble.js' data-key='${key.key}'></script>`;
    const origin = new URL(siteUrl).origin;
    expect(await check()).toEqual({ status: 'not_allowed', origin });
    await owner.client.patch(`/api/bots/${bot.id}/web`, { addOrigins: [origin] });
    expect(await check()).toEqual({ status: 'installed', origin });
  });

  it('never reaches private addresses with the real fetcher', async () => {
    const real = await startDashboard();
    try {
      const account = await real.newAccount('Fetch Shop');
      const boss = await real.member(account, 'owner');
      const bot = (
        await boss.client.post<{ id: string }>('/api/bots', { name: 'Bot', template: 'qa' })
      ).body;
      const reply = await boss.client.post<{ status: string; reason: string }>(
        `/api/bots/${bot.id}/web/check`,
        { url: 'http://127.0.0.1:5432/' },
      );
      // A mistake in the address itself is named...
      expect(reply.body).toEqual({
        status: 'unreachable',
        reason: 'Only ports 80 and 443 can be read.',
      });
      // ...but not why a host can't be reached: that would map names inside the network.
      const internal = await boss.client.post<{ status: string; reason: string }>(
        `/api/bots/${bot.id}/web/check`,
        { url: 'http://localhost/' },
      );
      expect(internal.body).toEqual({
        status: 'unreachable',
        reason: "We couldn't reach that address.",
      });
    } finally {
      await real.close();
    }
  });

  it("starts a test chat for the person who asks, on the dashboard's origin, and starts over", async () => {
    const bot = await newBot(); // a draft
    const first = await owner.client.post<{
      token: string;
      conversationId: string;
      bot: { handle: string; privacyUrl: string };
    }>(`/api/bots/${bot.id}/test-chat`, {});
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      token: expect.stringMatching(/^ses_/) as unknown,
      bot: { handle: bot.handle, privacyUrl: `${ORIGIN}/privacy/${bot.handle}` },
    });
    const session = await webChat.resolveWebSession(h.pool, first.body.token);
    expect(session?.origin).toBe(ORIGIN);
    const again = await owner.client.post<{ conversationId: string }>(
      `/api/bots/${bot.id}/test-chat`,
      {},
    );
    expect(again.body.conversationId).toBe(first.body.conversationId);
    const fresh = await owner.client.post<{ conversationId: string }>(
      `/api/bots/${bot.id}/test-chat`,
      { restart: true },
    );
    expect(fresh.body.conversationId).not.toBe(first.body.conversationId);
    // Agents read; they don't build.
    expect((await agent.client.post(`/api/bots/${bot.id}/test-chat`, {})).status).toBe(403);
  });
});

describe('finding the script tag', () => {
  it('reads the key from any quoting, and ignores other scripts', () => {
    const key = `pk_${'a'.repeat(32)}`;
    expect(findBubble(`<script src="https://r.example/v1/bubble.js" data-key="${key}">`)).toEqual({
      found: true,
      keys: [key],
    });
    expect(findBubble(`<SCRIPT data-key=${key} src=https://r.example/v1/bubble.js async>`)).toEqual(
      { found: true, keys: [key] },
    );
    expect(findBubble('<script src="/bubble.js"></script>')).toEqual({ found: false, keys: [] });
    expect(findBubble(`<scripts src="https://r.example/v1/bubble.js">`).found).toBe(false);
  });

  it('reads a hostile page in one pass: no pattern can make it backtrack (T-07)', () => {
    const started = performance.now();
    // Each of these kept the old patterns busy for seconds to minutes.
    findBubble(`<script ${'src='.repeat(400_000)}>`);
    findBubble(`<script src=${'/v1/'.repeat(300_000)}>`);
    findBubble('<script '.repeat(250_000));
    findBubble(`<script data-key=${'"='.repeat(500_000)}>`);
    findBubble(`<SCRIPT ${'a '.repeat(900_000)}>`);
    expect(performance.now() - started).toBeLessThan(1_000);
    // And it still finds the tag after a pile of other markup.
    const key = `pk_${'b'.repeat(32)}`;
    expect(
      findBubble(
        `${'<p>x</p>'.repeat(100_000)}<script src="https://r.example/v1/bubble.js?v=2" data-key="${key}" defer></script>`,
      ),
    ).toEqual({ found: true, keys: [key] });
  });
});
