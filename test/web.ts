/**
 * Test helpers for the web chat (Phase 3): an account with a bot, its keys and identity secret,
 * and the worker's steps for a web message (process → AI turn → send), with live events on the
 * test Redis under a prefix of their own.
 */
import { randomBytes } from 'node:crypto';
import {
  listBots,
  processEvent,
  runAiTurn,
  sendOutboundMessage,
  webChat,
  type AiTurnResult,
  type ProcessEventResult,
} from '../packages/core/src/index.js';
import {
  createLivePublisher,
  createLiveReader,
  type LiveReader,
} from '../packages/live/src/index.js';
import { createPool } from '../packages/db/src/index.js';
import { createProducerConnection } from '../packages/queue/src/index.js';
import { createHarness, type Harness, type HarnessDependencies } from './harness.js';
import { TEST_REDIS_URL, testUrls } from './support.js';
import { createTestTenant, type TestBotOptions } from './tenants.js';

export interface WebHarness {
  harness: Harness;
  /** For the narrow lookups (keys, sessions) made before an account is known. */
  pool: ReturnType<typeof createPool>;
  redis: ReturnType<typeof createProducerConnection>;
  /** Redis key prefix for this test file's live events and limits. */
  prefix: string;
  deps: HarnessDependencies;
  reader: LiveReader;
  /** An account with one bot (its ID is the account's), its web origins and keys. */
  bot(options?: WebBotOptions): Promise<WebTestBot>;
  /** The worker's steps for every saved, unprocessed web event of an account. */
  work(tenantId: string, eventId: string): Promise<ProcessEventResult & { ai: AiTurnResult[] }>;
  close(): Promise<void>;
}

export interface WebBotOptions extends TestBotOptions {
  allowedOrigins?: string[];
  /** Make an identity secret too. */
  identity?: boolean;
}

export interface WebTestBot {
  tenantId: string;
  botId: string;
  handle: string;
  publishableKey: string;
  secretKey: string;
  identitySecret?: string;
}

export async function createWebHarness(): Promise<WebHarness> {
  const harness = await createHarness();
  const pool = createPool(testUrls.app, { applicationName: 'test-web', max: 4, onError: () => {} });
  const redis = createProducerConnection(TEST_REDIS_URL);
  const prefix = `test-${randomBytes(4).toString('hex')}`;
  const deps: HarnessDependencies = {
    ...harness.deps,
    live: createLivePublisher(redis, { prefix }),
  };
  const reader = createLiveReader(redis, { prefix });

  async function bot(options: WebBotOptions = {}): Promise<WebTestBot> {
    const tenantId = await createTestTenant(harness.db, options.name ?? 'Web Shop', options);
    await webChat.updateWebOrigins(harness.db, tenantId, tenantId, {
      add: options.allowedOrigins ?? ['https://shop.example'],
    });
    const [bot] = await listBots(harness.db, tenantId);
    const publishable = await webChat.createApiKey(harness.db, tenantId, tenantId, {
      kind: 'publishable',
    });
    const secret = await webChat.createApiKey(harness.db, tenantId, tenantId, { kind: 'secret' });
    const identity = options.identity
      ? await webChat.rotateIdentitySecret(harness.db, harness.deps.keyring, tenantId, tenantId)
      : undefined;
    return {
      tenantId,
      botId: tenantId,
      handle: bot!.handle,
      publishableKey: publishable.key,
      secretKey: secret.key,
      identitySecret: identity?.secret,
    };
  }

  async function work(tenantId: string, eventId: string) {
    const result = await processEvent({ tenantId, eventId }, deps);
    const turns: AiTurnResult[] = [];
    for (const turn of result.aiTurns) {
      turns.push(
        await runAiTurn({ tenantId, ...turn }, deps, {
          leaseOwner: `test-${turn.messageId}`,
          isLastAttempt: true,
        }),
      );
    }
    for (const messageId of [...result.sends, ...turns.flatMap((t) => t.sends)]) {
      await sendOutboundMessage({ tenantId, messageId, isLastAttempt: false }, deps);
    }
    return { ...result, ai: turns };
  }

  return {
    harness,
    pool,
    redis,
    prefix,
    deps,
    reader,
    bot,
    work,
    close: async () => {
      await harness.close();
      await pool.end();
      redis.disconnect();
    },
  };
}
