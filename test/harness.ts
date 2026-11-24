/**
 * A test harness: businesses with their own bots on the fake Telegram, receiving updates
 * through the same functions the pipeline uses (save → process → AI turn → send). The AI is
 * the mock LLM; the burst pause (debounce) is skipped — the pipeline test covers it.
 */
import { randomBytes } from 'node:crypto';
import {
  connectTelegramBot,
  processEvent,
  recordTelegramUpdate,
  runAiTurn,
  sendOutboundMessage,
  type AiTurnDependencies,
  type AiTurnResult,
  type ProcessEventResult,
  type SendDependencies,
  type ProcessEventDependencies,
} from '../packages/core/src/index.js';
import { createLocalKeyring } from '../packages/crypto/src/index.js';
import { createDb, createPool, schema, withTenant, type Db } from '../packages/db/src/index.js';
import { MockLlmProvider } from '../packages/llm/src/index.js';
import {
  fakeBotToken,
  newBotId,
  startFakeTelegram,
  type FakeTelegramServer,
} from './fake-telegram.js';
import { testUrls } from './support.js';
import { createTestTenant } from './tenants.js';

export const quietLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

export type HarnessDependencies = ProcessEventDependencies & SendDependencies & AiTurnDependencies;

export interface Harness {
  telegram: FakeTelegramServer;
  db: Db;
  /** The mock AI: inspect what reached it, or make it fail. */
  llm: MockLlmProvider;
  deps: HarnessDependencies;
  business(name?: string): Promise<TestBusiness>;
  close(): Promise<void>;
}

export interface TestBusiness {
  tenantId: string;
  botId: number;
  channelId: string;
  /** Saves and processes one update, runs its AI turn, and by default delivers the replies. */
  receive(
    update: Record<string, unknown>,
    options?: { deliver?: boolean; ai?: boolean },
  ): Promise<ProcessEventResult & { ai: AiTurnResult[] }>;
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
  const llm = new MockLlmProvider();
  const deps: HarnessDependencies = {
    db,
    keyring: createLocalKeyring(new Map([[1, randomBytes(32)]])),
    telegramBaseUrl: telegram.baseUrl,
    pepper: 'test-pepper-0123456789-0123456789-abc',
    privacyUrl: 'https://replyo.example/privacy',
    llm,
    ai: { model: 'gpt-5-mini', maxOutputTokens: 800, timeoutMs: 5_000 },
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
      async receive(update, { deliver = true, ai = true } = {}) {
        const updateId = typeof update.update_id === 'number' ? update.update_id : nextUpdateId++;
        const recorded = await recordTelegramUpdate(db, {
          tenantId,
          channelId,
          update: { ...update, update_id: updateId },
        });
        if (recorded.status === 'malformed') throw new Error('malformed update');
        const result = await processEvent({ tenantId, eventId: recorded.eventId }, deps);
        const turns: AiTurnResult[] = [];
        if (ai) {
          for (const turn of result.aiTurns) {
            turns.push(
              await runAiTurn({ tenantId, ...turn }, deps, {
                leaseOwner: `test-${turn.messageId}`,
                isLastAttempt: true,
              }),
            );
          }
        }
        if (deliver) {
          for (const messageId of [...result.sends, ...turns.flatMap((t) => t.sends)]) {
            await sendOutboundMessage({ tenantId, messageId, isLastAttempt: false }, deps);
          }
        }
        return { ...result, ai: turns };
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
    llm,
    deps,
    business,
    close: async () => {
      await telegram.close();
      await pool.end();
    },
  };
}

export { schema };
