/**
 * The WhatsApp webhook, end to end with the fake WhatsApp delivering real, signed HTTP
 * requests: Meta's handshake, the signature check on the raw bytes, save first, dedupe, and
 * disconnected numbers (ARCHITECTURE §2 Step 1, D-029, T-01, T-02).
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connectWhatsAppNumber } from '@replyo/core';
import { createLocalKeyring, randomToken } from '@replyo/crypto';
import { createDb, createPool, schema, withTenant } from '@replyo/db';
import { createLogger } from '@replyo/observability';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  newPhoneNumberId,
  startFakeTelegram,
  type FakeTelegramServer,
} from '../../../test/fake-telegram.js';
import { testUrls } from '../../../test/support.js';
import { createTestTenant } from '../../../test/tenants.js';
import { waitFor } from '../../../test/wait.js';
import { createApp } from '../src/app.js';
import { whatsappWebhookRouter } from '../src/whatsapp-webhook.js';

const pool = createPool(testUrls.app, {
  applicationName: 'test-wa-webhook',
  max: 4,
  onError: () => {},
});
const db = createDb(pool);
const keyring = createLocalKeyring(new Map([[1, randomBytes(32)]]));
const enqueueEvent = vi.fn(() => Promise.resolve());
const silent = createLogger({ service: 'api-test', level: 'silent' });
const app = createApp({
  logger: silent,
  readinessChecks: [],
  routers: [whatsappWebhookRouter({ pool, db, keyring, enqueueEvent, logger: silent })],
});

let fakes: FakeTelegramServer;
let server: Server;
let apiUrl: string;
let tenantId: string;
let phoneNumberId: string;
let appSecret: string;
let verifyToken: string;
let webhookPath: string;

const eventsFor = (tenant: string) =>
  withTenant(db, tenant, (tx) => tx.select().from(schema.webhookEvents));
const sign = (body: string, secret = appSecret) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

beforeAll(async () => {
  fakes = await startFakeTelegram();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tenantId = await createTestTenant(db);
  phoneNumberId = newPhoneNumberId();
  appSecret = randomBytes(16).toString('hex');
  ({ verifyToken, webhookPath } = await connectWhatsAppNumber({
    db,
    keyring,
    graphBaseUrl: fakes.graphBaseUrl,
    apiVersion: 'v27.0',
    tenantId,
    botId: tenantId,
    phoneNumberId,
    wabaId: '8123456789',
    accessToken: `fake-${randomToken(24)}`,
    appSecret,
  }));
});
afterAll(async () => {
  await fakes.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});
beforeEach(() => enqueueEvent.mockClear());

describe("GET /webhooks/whatsapp/t/:key — Meta's handshake", () => {
  it("passes with this number's verify token, as the fake (like Meta) checks before delivering", async () => {
    const result = await fakes.whatsapp.registerWebhook(phoneNumberId, {
      url: `${apiUrl}${webhookPath}`,
      appSecret,
      verifyToken,
    });
    expect(result).toEqual({ verified: true });
  });

  it('refuses a wrong verify token or an unknown key with 403', async () => {
    const query = {
      'hub.mode': 'subscribe',
      'hub.challenge': '12345',
      'hub.verify_token': 'guess',
    };
    expect((await request(app).get(webhookPath).query(query)).status).toBe(403);
    const unknown = `/webhooks/whatsapp/t/${randomToken(16)}`;
    expect(
      (
        await request(app)
          .get(unknown)
          .query({ ...query, 'hub.verify_token': verifyToken })
      ).status,
    ).toBe(403);
  });
});

describe('POST /webhooks/whatsapp/t/:key', () => {
  it('saves a genuine webhook first, then queues it', async () => {
    const delivery = await fakes.whatsapp.injectInbound(phoneNumberId, {
      from: '919811111111',
      text: 'chai milegi?',
    });
    expect(delivery.delivered).toBe(true);
    const events = await eventsFor(tenantId);
    const event = events.find((e) => JSON.stringify(e.payload).includes(delivery.id));
    expect(event?.dedupKey).toMatch(/^wa:[0-9a-f-]{36}:[0-9a-f]{64}$/);
    expect(enqueueEvent).toHaveBeenCalledWith({ tenantId, eventId: event!.id });
  });

  it('stores a redelivered webhook once (Meta retries for up to 7 days, EC-A01)', async () => {
    const first = await fakes.whatsapp.injectInbound(phoneNumberId, {
      from: '919822222222',
      text: 'once',
    });
    const before = (await eventsFor(tenantId)).length;
    await fakes.whatsapp.injectInbound(phoneNumberId, { from: '919822222222', id: first.id });
    expect(await eventsFor(tenantId)).toHaveLength(before);
  });

  it('rejects a wrong signature, a tampered body and an unknown key with a bare 401, saving nothing', async () => {
    const before = (await eventsFor(tenantId)).length;
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const post = (path: string, signature?: string, payload = body) => {
      const req = request(app).post(path).set('content-type', 'application/json');
      return (signature ? req.set('x-hub-signature-256', signature) : req).send(payload);
    };
    for (const res of [
      await post(webhookPath),
      await post(webhookPath, sign(body, 'not-the-secret')),
      await post(webhookPath, sign(body), body.replace('[]', '[{}]')),
      await post(`/webhooks/whatsapp/t/${randomToken(16)}`, sign(body)),
    ]) {
      expect(res.status).toBe(401);
      expect(res.text).toBe('');
    }
    expect(await eventsFor(tenantId)).toHaveLength(before);
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it('keeps a genuine but unreadable body as failed, and still answers 200', async () => {
    const body = '{ not json';
    const res = await request(app)
      .post(webhookPath)
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', sign(body))
      .send(body);
    expect(res.status).toBe(200);
    const failed = (await eventsFor(tenantId)).filter((e) => e.status === 'failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it('stores a message containing a NUL character (jsonb would reject it)', async () => {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [],
      note: 'a\u0000b',
    });
    const res = await request(app)
      .post(webhookPath)
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', sign(body))
      .send(body);
    expect(res.status).toBe(200);
    await waitFor(() => enqueueEvent.mock.calls.length > 0 || undefined, {
      what: 'the event to be queued',
    });
  });

  it('accepts and drops webhooks for a disconnected number, so Meta stops retrying', async () => {
    const [channel] = await withTenant(db, tenantId, (tx) => tx.select().from(schema.channels));
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(schema.channels)
        .set({ status: 'disconnected' })
        .where(eq(schema.channels.id, channel!.id)),
    );
    const before = (await eventsFor(tenantId)).length;
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const res = await request(app)
      .post(webhookPath)
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', sign(body))
      .send(body);
    expect(res.status).toBe(200);
    expect(await eventsFor(tenantId)).toHaveLength(before);
  });
});
