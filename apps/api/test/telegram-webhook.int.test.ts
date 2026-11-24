/**
 * The Telegram webhook, end to end with the fake Telegram delivering real HTTP requests:
 * secret check, save first, dedupe, disconnected bots (EC-N01 – EC-N04, T-27).
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connectTelegramBot } from '@replyo/core';
import { createLocalKeyring } from '@replyo/crypto';
import { createDb, createPool, schema, withTenant } from '@replyo/db';
import { createLogger } from '@replyo/observability';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  fakeBotToken,
  newBotId,
  startFakeTelegram,
  type FakeTelegramServer,
} from '../../../test/fake-telegram.js';
import { testUrls } from '../../../test/support.js';
import { createTestTenant } from '../../../test/tenants.js';
import { textUpdate } from '../../../test/telegram-updates.js';
import { waitFor } from '../../../test/wait.js';
import { createApp } from '../src/app.js';
import { telegramWebhookRouter } from '../src/telegram-webhook.js';

const pool = createPool(testUrls.app, {
  applicationName: 'test-webhook',
  max: 4,
  onError: () => {},
});
const db = createDb(pool);
const enqueueEvent = vi.fn(() => Promise.resolve());
const app = createApp({
  logger: createLogger({ service: 'api-test', level: 'silent' }),
  readinessChecks: [],
  routers: [
    telegramWebhookRouter({
      pool,
      db,
      enqueueEvent,
      logger: createLogger({ service: 'api-test', level: 'silent' }),
    }),
  ],
});

let telegram: FakeTelegramServer;
let server: Server;
let tenantId: string;
let botId: number;
let webhookKey: string;

const eventsFor = (tenant: string) =>
  withTenant(db, tenant, (tx) => tx.select().from(schema.webhookEvents));

beforeAll(async () => {
  telegram = await startFakeTelegram();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tenantId = await createTestTenant(db);
  botId = newBotId();
  const bot = await connectTelegramBot({
    db,
    keyring: createLocalKeyring(new Map([[1, randomBytes(32)]])),
    telegramBaseUrl: telegram.baseUrl,
    tenantId,
    botId: tenantId,
    token: fakeBotToken(botId),
    transport: 'webhook',
    webhookBaseUrl: apiUrl,
    privacyUrl: 'https://replyo.example/privacy',
  });
  const [channel] = await withTenant(db, tenantId, (tx) =>
    tx.select().from(schema.channels).where(eq(schema.channels.id, bot.channelId)),
  );
  webhookKey = channel!.webhookKey!;
});

afterAll(async () => {
  await telegram.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe('POST /webhooks/telegram/:key', () => {
  it('saves a genuine update first, then queues it', async () => {
    const update = telegram.fake.injectUpdate(botId, textUpdate('mera order kab aayega?'));
    const [event] = await waitFor(
      async () => {
        const rows = await eventsFor(tenantId);
        return rows.length > 0 ? rows : undefined;
      },
      { what: 'the update to be saved' },
    );
    expect(event?.status).toBe('received');
    expect(event?.dedupKey).toMatch(new RegExp(`:${update.update_id}$`));
    expect(enqueueEvent).toHaveBeenCalledWith({ tenantId, eventId: event!.id });
  });

  it('stores a redelivered update once (EC-N01)', async () => {
    const update = telegram.fake.injectUpdate(botId, textUpdate('hello again'));
    await waitFor(async () => (await eventsFor(tenantId)).length === 2 || undefined);
    for (let i = 0; i < 4; i += 1) telegram.fake.injectUpdate(botId, update);
    await waitFor(() => telegram.fake.bot(botId).pending.length === 0 || undefined, {
      what: 'redeliveries to be acknowledged',
    });
    expect(await eventsFor(tenantId)).toHaveLength(2);
  });

  it('rejects a missing or wrong secret, and an unknown key, with the same bare 401 (T-27)', async () => {
    const before = (await eventsFor(tenantId)).length;
    const body = { update_id: 999_999, ...textUpdate('forged') };
    const missing = await request(app).post(`/webhooks/telegram/${webhookKey}`).send(body);
    const wrong = await request(app)
      .post(`/webhooks/telegram/${webhookKey}`)
      .set('x-telegram-bot-api-secret-token', 'not-the-secret')
      .send(body);
    const unknown = await request(app)
      .post(`/webhooks/telegram/${'A'.repeat(22)}`)
      .set('x-telegram-bot-api-secret-token', 'whatever')
      .send(body);
    for (const res of [missing, wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(res.text).toBe('');
    }
    expect(await eventsFor(tenantId)).toHaveLength(before);
  });

  it('accepts and drops updates for a disconnected bot, so Telegram stops retrying (EC-N04)', async () => {
    const before = (await eventsFor(tenantId)).length;
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(schema.channels)
        .set({ status: 'disconnected' })
        .where(eq(schema.channels.webhookKey, webhookKey)),
    );
    telegram.fake.injectUpdate(botId, textUpdate('anyone there?'));
    await waitFor(() => telegram.fake.bot(botId).pending.length === 0 || undefined, {
      what: 'the update to be acknowledged',
    });
    expect(await eventsFor(tenantId)).toHaveLength(before);
  });
});
