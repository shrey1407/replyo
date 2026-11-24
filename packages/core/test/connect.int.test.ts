import { randomBytes } from 'node:crypto';
import { createLocalKeyring } from '@replyo/crypto';
import { createDb, createPool, schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fakeBotToken,
  newBotId,
  startFakeTelegram,
  type FakeTelegramServer,
} from '../../../test/fake-telegram.js';
import { testUrls } from '../../../test/support.js';
import { createTestTenant } from '../../../test/tenants.js';
import { connectTelegramBot, TelegramConnectError, telegramTokenContext } from '../src/index.js';

const pool = createPool(testUrls.app, {
  applicationName: 'test-connect',
  max: 2,
  onError: () => {},
});
const db = createDb(pool);
const keyring = createLocalKeyring(new Map([[1, randomBytes(32)]]));
let telegram: FakeTelegramServer;

const connect = (tenantId: string, token: string, transport: 'polling' | 'webhook' = 'polling') =>
  connectTelegramBot({
    db,
    keyring,
    telegramBaseUrl: telegram.baseUrl,
    tenantId,
    botId: tenantId,
    token,
    transport,
    webhookBaseUrl: 'https://api.replyo.example',
    privacyUrl: 'https://replyo.example/privacy',
  });

const errorCode = (work: Promise<unknown>) =>
  work.then(
    () => 'no error',
    (err: unknown) => (err instanceof TelegramConnectError ? err.code : String(err)),
  );

beforeAll(async () => {
  telegram = await startFakeTelegram();
});

afterAll(async () => {
  await telegram.close();
  await pool.end();
});

describe('connectTelegramBot', () => {
  it('connects a bot: active channel, encrypted token, commands and profile set', async () => {
    const tenantId = await createTestTenant(db, 'Shah & Sons');
    const botId = newBotId();
    const token = fakeBotToken(botId);

    const bot = await connect(tenantId, token);
    expect(bot).toMatchObject({
      botUserId: botId,
      username: `mock_${botId}_bot`,
      transport: 'polling',
    });

    const [row] = await withTenant(db, tenantId, (tx) =>
      tx
        .select()
        .from(schema.telegramBots)
        .innerJoin(schema.channels, eq(schema.channels.id, schema.telegramBots.channelId)),
    );
    expect(row?.channels.status).toBe('active');
    expect(row?.channels.webhookKey).toBeNull();
    const sealed = row!.telegram_bots.tokenCiphertext!;
    expect(sealed.includes(Buffer.from(token))).toBe(false);
    expect(keyring.open(sealed, telegramTokenContext(bot.channelId))).toBe(token);

    const calls = telegram.fake.calls(botId).map((c) => c.method);
    expect(calls).toEqual(
      expect.arrayContaining(['setMyCommands', 'setMyDescription', 'setMyShortDescription']),
    );
    expect(calls).not.toContain('setWebhook');
  });

  it('sets a webhook with a secret in webhook mode, and keeps only its hash', async () => {
    const tenantId = await createTestTenant(db);
    const botId = newBotId();
    const bot = await connect(tenantId, fakeBotToken(botId), 'webhook');

    const [setWebhook] = telegram.fake.calls(botId, 'setWebhook');
    expect(setWebhook?.params.url).toMatch(
      /^https:\/\/api\.replyo\.example\/webhooks\/telegram\/[A-Za-z0-9_-]{22}$/,
    );
    expect(setWebhook?.params.allowed_updates).toEqual([
      'message',
      'edited_message',
      'callback_query',
      'my_chat_member',
    ]);
    const [row] = await withTenant(db, tenantId, (tx) =>
      tx.select().from(schema.telegramBots).where(eq(schema.telegramBots.channelId, bot.channelId)),
    );
    expect(row?.secretHash?.length).toBe(32); // a SHA-256, never the secret itself
  });

  it('reconnecting the same bot keeps its channel and the previous secret for 10 minutes', async () => {
    const tenantId = await createTestTenant(db);
    const botId = newBotId();
    const first = await connect(tenantId, fakeBotToken(botId), 'webhook');
    const second = await connect(tenantId, fakeBotToken(botId), 'webhook');
    expect(second.channelId).toBe(first.channelId);

    const [row] = await withTenant(db, tenantId, (tx) => tx.select().from(schema.telegramBots));
    expect(row?.prevSecretHash?.length).toBe(32);
    expect(row?.prevSecretValidUntil!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it('refuses a bot that already belongs to another business (EC-N32)', async () => {
    const botId = newBotId();
    await connect(await createTestTenant(db), fakeBotToken(botId));
    expect(await errorCode(connect(await createTestTenant(db), fakeBotToken(botId)))).toBe(
      'already_connected',
    );
  });

  it("won't poll a bot that has a webhook, and never deletes that webhook (EC-N08)", async () => {
    const botId = newBotId();
    await connect(await createTestTenant(db), fakeBotToken(botId), 'webhook');
    const before = telegram.fake.calls(botId).length;

    expect(await errorCode(connect(await createTestTenant(db), fakeBotToken(botId)))).toBe(
      'webhook_in_use',
    );
    const after = telegram.fake
      .calls(botId)
      .slice(before)
      .map((c) => c.method);
    expect(after).not.toContain('deleteWebhook');
  });

  it('rejects malformed tokens and tokens Telegram refuses', async () => {
    const tenantId = await createTestTenant(db);
    expect(await errorCode(connect(tenantId, 'not-a-token'))).toBe('invalid_token');

    const botId = newBotId();
    telegram.fake.injectFailure(botId, {
      method: 'getMe',
      errorCode: 401,
      description: 'Unauthorized',
    });
    expect(await errorCode(connect(tenantId, fakeBotToken(botId)))).toBe('invalid_token');
  });

  it('a new bot replaces the old one: one live Telegram bot per business', async () => {
    const tenantId = await createTestTenant(db);
    const old = await connect(tenantId, fakeBotToken(newBotId()));
    const replacement = await connect(tenantId, fakeBotToken(newBotId()));

    const rows = await withTenant(db, tenantId, (tx) =>
      tx
        .select({
          id: schema.channels.id,
          status: schema.channels.status,
          token: schema.telegramBots.tokenCiphertext,
        })
        .from(schema.channels)
        .innerJoin(schema.telegramBots, eq(schema.telegramBots.channelId, schema.channels.id)),
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(old.channelId)).toMatchObject({ status: 'disconnected', token: null });
    expect(byId.get(replacement.channelId)?.status).toBe('active');
  });

  it('an older bot coming back takes over its old channel and retires the current bot', async () => {
    const tenantId = await createTestTenant(db);
    const firstBotId = newBotId();
    const first = await connect(tenantId, fakeBotToken(firstBotId));
    const second = await connect(tenantId, fakeBotToken(newBotId()));
    const back = await connect(tenantId, fakeBotToken(firstBotId));
    expect(back.channelId).toBe(first.channelId);

    const rows = await withTenant(db, tenantId, (tx) =>
      tx
        .select({
          id: schema.channels.id,
          status: schema.channels.status,
          token: schema.telegramBots.tokenCiphertext,
        })
        .from(schema.channels)
        .innerJoin(schema.telegramBots, eq(schema.telegramBots.channelId, schema.channels.id)),
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(first.channelId)?.status).toBe('active');
    expect(byId.get(first.channelId)?.token).not.toBeNull();
    expect(byId.get(second.channelId)).toMatchObject({ status: 'disconnected', token: null });
  });

  it("a failed connect changes nothing: the business's live bot stays live", async () => {
    const taken = newBotId();
    await connect(await createTestTenant(db), fakeBotToken(taken));
    const tenantId = await createTestTenant(db);
    const live = await connect(tenantId, fakeBotToken(newBotId()));

    expect(await errorCode(connect(tenantId, fakeBotToken(taken)))).toBe('already_connected');
    const [row] = await withTenant(db, tenantId, (tx) =>
      tx
        .select({ status: schema.channels.status })
        .from(schema.channels)
        .where(eq(schema.channels.id, live.channelId)),
    );
    expect(row?.status).toBe('active');
  });
});
