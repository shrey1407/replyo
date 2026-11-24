/**
 * A test harness: businesses with their own bots on the fake Telegram, receiving updates
 * through the same functions the pipeline uses (save → process → send).
 */
import { randomBytes } from 'node:crypto';
import {
  connectTelegramBot,
  processEvent,
  recordTelegramUpdate,
  sendOutboundMessage,
  type ProcessEventResult,
  type SendDependencies,
  type ProcessEventDependencies,
} from '../packages/core/src/index.js';
import { createLocalKeyring } from '../packages/crypto/src/index.js';
import { createDb, createPool, schema, withTenant, type Db } from '../packages/db/src/index.js';
import {
  fakeBotToken,
  newBotId,
  startFakeTelegram,
  type FakeTelegramServer,
} from './fake-telegram.js';
import { testUrls } from './support.js';
import { createTestTenant } from './tenants.js';

export const quietLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

export interface Harness {
  telegram: FakeTelegramServer;
  db: Db;
  deps: ProcessEventDependencies & SendDependencies;
  business(name?: string): Promise<TestBusiness>;
  close(): Promise<void>;
}

export interface TestBusiness {
  tenantId: string;
  botId: number;
  channelId: string;
  /** Saves and processes one update; by default also delivers the replies it queued. */
  receive(
    update: Record<string, unknown>,
    options?: { deliver?: boolean },
  ): Promise<ProcessEventResult>;
  /** Every sendMessage this business's bot made, in order. */
  sent(): { text: string; params: Record<string, unknown> }[];
  /** Runs a callback inside this business's tenant scope. */
  query<T>(work: Parameters<typeof withTenant<T>>[2]): Promise<T>;
}

export async function createHarness(): Promise<Harness> {
  const telegram = await startFakeTelegram();
  const pool = createPool(testUrls.app, {
    applicationName: 'test-harness',
    max: 4,
    onError: () => {},
  });
  const db = createDb(pool);
  const deps = {
    db,
    keyring: createLocalKeyring(new Map([[1, randomBytes(32)]])),
    telegramBaseUrl: telegram.baseUrl,
    pepper: 'test-pepper-0123456789-0123456789-abc',
    privacyUrl: 'https://replyo.example/privacy',
    logger: quietLogger,
  };

  async function business(name = 'Test Shop'): Promise<TestBusiness> {
    const tenantId = await createTestTenant(db, name);
    const botId = newBotId();
    const { channelId } = await connectTelegramBot({
      ...deps,
      tenantId,
      token: fakeBotToken(botId),
      transport: 'polling',
    });
    let nextUpdateId = 1;
    return {
      tenantId,
      botId,
      channelId,
      async receive(update, { deliver = true } = {}) {
        const updateId = typeof update.update_id === 'number' ? update.update_id : nextUpdateId++;
        const recorded = await recordTelegramUpdate(db, {
          tenantId,
          channelId,
          update: { ...update, update_id: updateId },
        });
        if (recorded.status === 'malformed') throw new Error('malformed update');
        const result = await processEvent({ tenantId, eventId: recorded.eventId }, deps);
        if (deliver) {
          for (const messageId of result.sends) {
            await sendOutboundMessage({ tenantId, messageId, isLastAttempt: false }, deps);
          }
        }
        return result;
      },
      sent: () =>
        telegram.fake
          .calls(botId, 'sendMessage')
          .map((call) => ({ text: String(call.params.text), params: call.params })),
      query: (work) => withTenant(db, tenantId, work),
    };
  }

  return {
    telegram,
    db,
    deps,
    business,
    close: async () => {
      await telegram.close();
      await pool.end();
    },
  };
}

export { schema };
