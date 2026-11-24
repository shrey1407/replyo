/**
 * The long-polling path used on a laptop (ARCHITECTURE §18.4): same save-first code as the
 * webhook, updates confirmed only after they are stored, one poller per bot.
 */
import { randomBytes } from 'node:crypto';
import { createLocalKeyring } from '@replyo/crypto';
import { createDb, createPool, schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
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
import { connectTelegramBot, startTelegramPolling, type TelegramPoller } from '../src/index.js';

const pool = createPool(testUrls.app, {
  applicationName: 'test-poller',
  max: 4,
  onError: () => {},
});
const db = createDb(pool);
const keyring = createLocalKeyring(new Map([[1, randomBytes(32)]]));
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
let telegram: FakeTelegramServer;
let tenantId: string;
let botId: number;
let channelId: string;
let poller: TelegramPoller;
const enqueueEvent = vi.fn(() => Promise.resolve());

const startPoller = (ownerId: string) =>
  startTelegramPolling({
    pool,
    db,
    keyring,
    telegramBaseUrl: telegram.baseUrl,
    enqueueEvent,
    logger: quiet,
    ownerId,
    discoveryIntervalMs: 100,
    longPollSeconds: 1,
    onlyChannels: [channelId],
  });

beforeAll(async () => {
  telegram = await startFakeTelegram();
  tenantId = await createTestTenant(db);
  botId = newBotId();
  ({ channelId } = await connectTelegramBot({
    db,
    keyring,
    telegramBaseUrl: telegram.baseUrl,
    tenantId,
    botId: tenantId,
    token: fakeBotToken(botId),
    transport: 'polling',
    privacyUrl: 'https://replyo.example/privacy',
  }));
  poller = startPoller('poller-a');
});

afterAll(async () => {
  await poller.stop();
  await telegram.close();
  await pool.end();
});

const botRow = async () =>
  (await withTenant(db, tenantId, (tx) => tx.select().from(schema.telegramBots)))[0]!;

/** Waits until the update with this ID is in the inbox. */
const saved = (updateId: number) =>
  waitFor(
    async () => {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(schema.webhookEvents)
          .where(eq(schema.webhookEvents.dedupKey, `tg:${channelId}:${updateId}`)),
      );
      return rows[0];
    },
    { what: `update ${updateId} to be saved` },
  );

describe('startTelegramPolling', () => {
  it('saves polled updates, queues them, then confirms them to Telegram', async () => {
    const update = telegram.fake.injectUpdate(botId, textUpdate('hi from the laptop'));
    const event = await saved(update.update_id);
    expect(enqueueEvent).toHaveBeenCalledWith({ tenantId, eventId: event.id });
    await waitFor(() => telegram.fake.bot(botId).pending.length === 0 || undefined, {
      what: 'Telegram to drop the confirmed update',
    });
  });

  it('keeps receiving when update IDs jump backwards, as after a week without updates', async () => {
    const before = telegram.fake.injectUpdate(botId, textUpdate('before a quiet week'));
    await saved(before.update_id);
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // an empty long poll goes by
    // After a week with no updates Telegram picks the next update_id at random: it can be lower.
    const after = telegram.fake.injectUpdate(botId, {
      ...textUpdate('after a quiet week'),
      update_id: before.update_id - 1_000,
    });
    await saved(after.update_id);
  });

  it('lets only one poller hold a bot', async () => {
    const second = startPoller('poller-b');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect((await botRow()).pollLeaseOwner).toBe('poller-a');
    await second.stop();
  });

  it('releases its lease when stopped, so another process can take over at once', async () => {
    await poller.stop();
    expect((await botRow()).pollLeaseOwner).toBeNull();
    poller = startPoller('poller-c');
    await waitFor(async () => (await botRow()).pollLeaseOwner === 'poller-c' || undefined, {
      what: 'the new poller to take over',
    });
  });

  it("a restarted poller doesn't skip updates whose IDs went backwards while it was down", async () => {
    const before = telegram.fake.injectUpdate(botId, textUpdate('before the restart'));
    await saved(before.update_id);
    await poller.stop();
    const after = telegram.fake.injectUpdate(botId, {
      ...textUpdate('while the worker was down'),
      update_id: before.update_id - 5_000,
    });
    poller = startPoller('poller-d');
    await saved(after.update_id);
  });
});
