/**
 * A test harness: businesses with their own bots on the fake Telegram, receiving updates
 * through the same functions the pipeline uses (save → process → AI turn → send). The AI is
 * the mock LLM; the burst pause (debounce) is skipped — the pipeline test covers it.
 */
import { randomBytes } from 'node:crypto';
import {
  connectTelegramBot,
  connectWhatsAppNumber,
  createSafeFetcher,
  createToolbox,
  processEvent,
  recordTelegramUpdate,
  recordWhatsAppEvent,
  runAiTurn,
  sendOutboundMessage,
  type AiTurnDependencies,
  type AiTurnResult,
  type IngestDependencies,
  type ProcessEventResult,
  type SendDependencies,
  type ProcessEventDependencies,
  type ToolServices,
} from '../packages/core/src/index.js';
import { createLocalKeyring, randomToken } from '../packages/crypto/src/index.js';
import type { WhatsAppInboundInput } from '../apps/mock-channels/src/whatsapp-fake.js';
import { createDb, createPool, schema, withTenant, type Db } from '../packages/db/src/index.js';
import { MockLlmProvider } from '../packages/llm/src/index.js';
import {
  fakeBotToken,
  newBotId,
  newPhoneNumberId,
  startFakeTelegram,
  type FakeTelegramServer,
} from './fake-telegram.js';
import { testUrls } from './support.js';
import { createTestTenant, type TestBotOptions } from './tenants.js';

export const quietLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

export type HarnessDependencies = ProcessEventDependencies &
  SendDependencies &
  AiTurnDependencies &
  IngestDependencies;

export interface Harness {
  telegram: FakeTelegramServer;
  db: Db;
  /** The mock AI: inspect what reached it, or make it fail. */
  llm: MockLlmProvider;
  deps: HarnessDependencies;
  business(name?: string, bot?: TestBotOptions): Promise<TestBusiness>;
  /** A new fake Telegram bot for an existing Replyo bot — e.g. a second bot in one account. */
  telegramBot(tenantId: string, replyoBotId: string): Promise<TestBusiness>;
  /** A business with a WhatsApp number on the fake WhatsApp. */
  whatsappBusiness(name?: string, bot?: TestBotOptions): Promise<WhatsAppTestBusiness>;
  close(): Promise<void>;
}

export interface TestBusiness {
  tenantId: string;
  /** The Replyo bot (D-051); its ID is the account's ID. */
  replyoBotId: string;
  /** The fake Telegram bot's user ID. */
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

export interface WhatsAppTestBusiness {
  tenantId: string;
  channelId: string;
  phoneNumberId: string;
  /** Shown to the owner at connect time; needed to set the webhook up. */
  verifyToken: string;
  webhookPath: string;
  appSecret: string;
  /**
   * Plays the customer: the fake builds Meta's webhook payload, which is saved, processed,
   * answered by the AI and (by default) sent — the same steps as the pipeline.
   */
  receive(
    input: WhatsAppInboundInput,
    options?: { deliver?: boolean; ai?: boolean },
  ): Promise<ProcessEventResult & { ai: AiTurnResult[] }>;
  /** Saves and processes a raw webhook payload (statuses, odd shapes). */
  receivePayload(payload: unknown): Promise<ProcessEventResult>;
  /** Every message this number sent, in order. */
  sent(): { to: string; text: string; params: Record<string, unknown>; wamid?: string }[];
  query<T>(work: Parameters<typeof withTenant<T>>[2]): Promise<T>;
}

/** What order tools reach in tests: the fakes, with the same keys and pepper as the harness. */
export function skillServices(
  fakes: FakeTelegramServer,
  keyring: ReturnType<typeof createLocalKeyring>,
  pepper: string,
): ToolServices {
  const port = Number(new URL(fakes.root).port);
  return {
    keyring,
    pepper,
    fetcher: createSafeFetcher({ allowAddress: (a) => a === '127.0.0.1', allowPorts: [port] }),
    shopify: { baseUrl: (shop) => `${fakes.root}/shopify/${shop}` },
    allowHttpOrderApi: true,
    // Bookings' advances: each business's own account on the fake Razorpay.
    payments: { razorpayBaseUrl: `${fakes.root}/razorpay` },
  };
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
  const keyring = createLocalKeyring(new Map([[1, randomBytes(32)]]));
  const pepper = 'test-pepper-0123456789-0123456789-abc';
  const deps: HarnessDependencies = {
    db,
    keyring,
    telegramBaseUrl: telegram.baseUrl,
    pepper,
    privacyUrl: 'https://replyo.example/privacy',
    whatsapp: { graphBaseUrl: telegram.graphBaseUrl, apiVersion: 'v27.0' },
    llm,
    ai: { model: 'gpt-5-mini', maxOutputTokens: 800, timeoutMs: 5_000 },
    embedding: { model: 'text-embedding-3-small', dimensions: 1536, timeoutMs: 5_000 },
    // Refuses private addresses, as in production; tests that crawl a local site pass their own.
    fetcher: createSafeFetcher(),
    // Replyo's own tools (Phase 5), with order sources: the fake Shopify, and the sample store's
    // own API on plain http at 127.0.0.1 (allowed here only). Tests needing plugins set their own.
    tools: createToolbox({
      logger: quietLogger,
      services: skillServices(telegram, keyring, pepper),
    }),
    logger: quietLogger,
  };

  async function business(name = 'Test Shop', bot: TestBotOptions = {}): Promise<TestBusiness> {
    const tenantId = await createTestTenant(db, name, bot);
    return telegramBot(tenantId, tenantId);
  }

  /** Connects a new fake Telegram bot to an existing Replyo bot (any bot of any account). */
  async function telegramBot(tenantId: string, replyoBotId: string): Promise<TestBusiness> {
    const botId = newBotId();
    const { channelId } = await connectTelegramBot({
      ...deps,
      tenantId,
      botId: replyoBotId,
      token: fakeBotToken(botId),
      transport: 'polling',
    });
    let nextUpdateId = 1;
    return {
      tenantId,
      replyoBotId,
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

  async function whatsappBusiness(
    name = 'Test WhatsApp Shop',
    bot: TestBotOptions = {},
  ): Promise<WhatsAppTestBusiness> {
    const tenantId = await createTestTenant(db, name, bot);
    const phoneNumberId = newPhoneNumberId();
    const appSecret = randomBytes(16).toString('hex');
    const connected = await connectWhatsAppNumber({
      ...deps,
      graphBaseUrl: telegram.graphBaseUrl,
      apiVersion: 'v27.0',
      tenantId,
      botId: tenantId,
      phoneNumberId,
      wabaId: `8${phoneNumberId}`,
      accessToken: `fake-${randomToken(24)}`,
      appSecret,
    });
    const process = async (payload: unknown) => {
      const recorded = await recordWhatsAppEvent(db, {
        tenantId,
        channelId: connected.channelId,
        rawBody: Buffer.from(JSON.stringify(payload)),
      });
      if (recorded.status === 'malformed') throw new Error('malformed payload');
      return processEvent({ tenantId, eventId: recorded.eventId }, deps);
    };
    return {
      tenantId,
      channelId: connected.channelId,
      phoneNumberId,
      verifyToken: connected.verifyToken,
      webhookPath: connected.webhookPath,
      appSecret,
      receivePayload: process,
      async receive(input, { deliver = true, ai = true } = {}) {
        const { payload } = await telegram.whatsapp.injectInbound(phoneNumberId, input);
        const result = await process(payload);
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
        telegram.whatsapp
          .calls(phoneNumberId, 'sendMessage')
          .filter((call) => call.status === 200 && call.params.type === 'text')
          .map((call) => ({
            to: String(call.params.to ?? call.params.recipient),
            text: (() => {
              const body = (call.params.text as { body?: unknown } | undefined)?.body;
              return typeof body === 'string' ? body : '';
            })(),
            params: call.params,
            wamid: call.wamid,
          })),
      query: (work) => withTenant(db, tenantId, work),
    };
  }

  return {
    telegram,
    db,
    llm,
    deps,
    business,
    telegramBot,
    whatsappBusiness,
    close: async () => {
      await telegram.close();
      await pool.end();
    },
  };
}

export { schema };
