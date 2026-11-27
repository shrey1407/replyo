/**
 * The web chat's pages (D-047, D-068): the loader, the bubble's iframe page that browsers show
 * only inside the bot's allowed sites (EC-P01), and the shareable link page with its QR code.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { webChat } from '@replyo/core';
import { createLogger } from '@replyo/observability';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWebHarness, type WebHarness, type WebTestBot } from '../../../test/web.js';
import { createApp } from '../src/app.js';
import { webPagesRouter } from '../src/chat/pages.js';

const SHOP = 'https://shop.example';
let w: WebHarness;
let shop: WebTestBot;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  w = await createWebHarness();
  shop = await w.bot({ name: 'Kurta <Corner>', allowedOrigins: [SHOP, 'https://*.brand.example'] });
  const assets = mkdtempSync(path.join(tmpdir(), 'replyo-web-chat-'));
  for (const file of ['bubble.js', 'frame.js', 'link.js']) {
    writeFileSync(path.join(assets, file), `/* ${file} */`);
  }
  app = createApp({
    logger: createLogger({ service: 'api-test', level: 'silent' }),
    readinessChecks: [],
    routers: [
      webPagesRouter({
        pool: w.pool,
        db: w.harness.db,
        logger: createLogger({ service: 'api-test', level: 'silent' }),
        publicOrigin: 'https://replyo.example',
        assetsDir: assets,
      }),
    ],
  });
});
afterAll(async () => {
  await w.close();
});

const csp = (res: { headers: Record<string, string | undefined> }) =>
  res.headers['content-security-policy'] ?? '';

describe('the script-tag bubble', () => {
  it('serves the loader to any site', async () => {
    const res = await request(app).get('/v1/bubble.js');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/javascript/);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
  });

  it('tells the loader to draw nothing on a site that is not allowed (EC-P01)', async () => {
    const allowed = await request(app)
      .get('/v1/bubble/config')
      .query({ key: shop.publishableKey })
      .set('origin', 'https://www.brand.example');
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ name: 'Kurta <Corner>', accentColor: null });
    const copycat = await request(app)
      .get('/v1/bubble/config')
      .query({ key: shop.publishableKey })
      .set('origin', 'https://copycat.example');
    expect(copycat.status).toBe(403);
    const secret = await request(app)
      .get('/v1/bubble/config')
      .query({ key: shop.secretKey })
      .set('origin', SHOP);
    expect(secret.status).toBe(404);
  });

  it("lets browsers frame the chat only inside the bot's sites, with a strict policy", async () => {
    const res = await request(app)
      .get('/v1/frame')
      .query({ key: shop.publishableKey, parent: SHOP });
    expect(res.status).toBe(200);
    const policy = csp(res);
    expect(policy).toContain(`frame-ancestors ${SHOP} https://*.brand.example`);
    expect(policy).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(policy).toMatch(/style-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
    expect(policy).not.toContain('unsafe-inline');
    expect(res.headers['x-frame-options']).toBeUndefined();
    expect(res.text).toContain('<title>Chat with Kurta &lt;Corner&gt;</title>');
    const nonce = /'nonce-([^']+)'/.exec(policy)![1]!;
    expect(res.text).toContain(`data-nonce="${nonce}"`);
  });

  it('refuses a frame for another parent, an unknown key, or a revoked one', async () => {
    const otherParent = await request(app)
      .get('/v1/frame')
      .query({ key: shop.publishableKey, parent: 'https://copycat.example' });
    expect(otherParent.status).toBe(403);
    const unknown = await request(app)
      .get('/v1/frame')
      .query({ key: `pk_${'x'.repeat(32)}`, parent: SHOP });
    expect(unknown.status).toBe(404);
    expect(csp(unknown)).toContain("frame-ancestors 'none'");
    const bot = await w.bot({ allowedOrigins: [SHOP] });
    const [key] = await webChat.listApiKeys(w.harness.db, bot.tenantId, bot.botId);
    await webChat.revokeApiKey(w.harness.db, bot.tenantId, bot.botId, key!.id);
    const revoked = await request(app)
      .get('/v1/frame')
      .query({ key: bot.publishableKey, parent: SHOP });
    expect(revoked.status).toBe(404);
  });

  it('frames nowhere when the bot has no allowed origins', async () => {
    const bot = await w.bot({ allowedOrigins: [] });
    const res = await request(app)
      .get('/v1/frame')
      .query({ key: bot.publishableKey, parent: SHOP });
    expect(csp(res)).toContain("frame-ancestors 'none'");
  });

  it('serves only its own scripts', async () => {
    expect((await request(app).get('/v1/assets/frame.js')).status).toBe(200);
    expect((await request(app).get('/v1/assets/..%2F..%2Fpackage.json')).status).toBe(404);
    expect((await request(app).get('/v1/assets/secret.js')).status).toBe(404);
  });
});

describe('the shareable link page', () => {
  it('serves a live bot’s chat page, which no other site may frame', async () => {
    const res = await request(app).get(`/c/${shop.handle}`);
    expect(res.status).toBe(200);
    expect(csp(res)).toContain("frame-ancestors 'none'");
    expect(res.text).toContain('<title>Kurta &lt;Corner&gt; — chat</title>');
    expect(res.text).toContain(`data-handle="${shop.handle}"`);
    expect(res.text).toContain('/v1/assets/link.js');
  });

  it('draws a QR code of the link, as an SVG that runs nothing', async () => {
    const res = await request(app).get(`/c/${shop.handle}/qr.svg`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/svg\+xml/);
    expect(String(res.body)).toContain('<svg');
    expect(csp(res)).toContain("default-src 'none'");
  });

  it('shows nothing for a bot that is not live, or does not exist', async () => {
    const bot = await w.bot();
    const { updateBot } = await import('@replyo/core');
    await updateBot(w.harness.db, bot.tenantId, bot.botId, { status: 'paused' });
    // A real bot that is paused says so (EC-Q07); an unknown link is simply not found.
    const paused = await request(app).get(`/c/${bot.handle}`);
    expect(paused.status).toBe(503);
    expect(paused.text).toContain('isn’t available right now');
    expect(paused.text).not.toContain('link.js');
    expect((await request(app).get(`/c/${bot.handle}/qr.svg`)).status).toBe(404);
    expect((await request(app).get('/c/no-such-bot-anywhere')).status).toBe(404);
  });
});
