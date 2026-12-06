import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { CHANNEL_TYPES } from '@replyo/channels';
import { loadOrExit, loadWorkerConfig } from '@replyo/config';
import {
  createRazorpayClient,
  createSafeFetcher,
  createToolbox,
  startTelegramPolling,
  type TelegramPoller,
} from '@replyo/core';
import { createLocalKeyring, parseKeyring } from '@replyo/crypto';
import { createOpenAiProvider, isPriced, MockLlmProvider, withCircuitBreaker } from '@replyo/llm';
import {
  assertAppRoleSafe,
  createDb,
  createPool,
  databaseReadinessCheck,
  defaultMigrationsDir,
  loadMigrations,
  requiredSchemaVersion,
  schema,
} from '@replyo/db';
import { createLivePublisher } from '@replyo/live';
import { createLogger, flushErrorReports, initSentry, reportError } from '@replyo/observability';
import { plugins } from '@replyo/plugins';
import { createQueues, createWorkerConnection, enqueueEvent } from '@replyo/queue';
import { createShutdown, redisReadinessCheck, runReadinessChecks } from '@replyo/shared';
import { scheduleMaintenance, startJobWorkers } from './jobs.js';
import { createSmtpMailer } from './mailer.js';
import { createRedisPacer } from './pacer.js';

/**
 * The background worker: processes saved events, sends replies, and — on a laptop — polls
 * Telegram for updates. Configuration, connections, health checks and graceful shutdown
 * work as in Phase 0.
 */

const config = loadOrExit(() => loadWorkerConfig());
const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL, env: config.APP_ENV });
initSentry({ dsn: config.SENTRY_DSN, environment: config.APP_ENV });

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled promise rejection');
  reportError(reason);
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception');
  reportError(err);
  void flushErrorReports().finally(() => process.exit(1));
});

// Workers get longer to finish jobs in flight than the api gets for requests (§4.7).
// Handlers close in reverse order of registration.
const shutdown = createShutdown({ timeoutMs: 30_000, logger });
shutdown.listen();
shutdown.register({ name: 'error reports', close: () => flushErrorReports() });

const pool = createPool(config.DATABASE_URL, {
  applicationName: 'replyo-worker',
  max: config.DATABASE_POOL_MAX,
  statementTimeoutMs: 60_000,
  onError: (err) => logger.error({ err }, 'database pool error'),
});
shutdown.register({ name: 'database', close: () => pool.end() });

await assertAppRoleSafe(pool);
const schemaVersion = requiredSchemaVersion(await loadMigrations(defaultMigrationsDir()));
const db = createDb(pool);
const keyring = createLocalKeyring(parseKeyring(config.ENCRYPTION_KEYS));

const redis = createWorkerConnection(config.REDIS_URL);
redis.on('error', (err) => logger.warn({ err }, 'redis connection error'));
shutdown.register({ name: 'redis', close: async () => void (await redis.quit()) });
const queues = createQueues(redis);
shutdown.register({ name: 'queues', close: () => queues.close() });

// The AI (D-011). The breaker stops hammering a provider that is down (ARCHITECTURE §4.8).
const llm =
  config.LLM_PROVIDER === 'openai'
    ? withCircuitBreaker(
        createOpenAiProvider({ apiKey: config.LLM_API_KEY!, baseUrl: config.LLM_BASE_URL }),
      )
    : new MockLlmProvider();

// Owner emails (Phase 5): Mailpit locally; nothing is sent without SMTP_URL.
const mailer = config.SMTP_URL
  ? createSmtpMailer({ url: config.SMTP_URL, from: config.EMAIL_FROM })
  : undefined;
if (mailer) shutdown.register({ name: 'mailer', close: () => mailer.close() });

// Billing (D-110), as the api has it: Razorpay in test mode when its keys are set. The worker
// only cancels: deleting an account ends what is left of its subscription first (D-108).
const razorpay =
  config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET
    ? createRazorpayClient({
        baseUrl: config.RAZORPAY_API_BASE_URL ?? 'https://api.razorpay.com',
        keyId: config.RAZORPAY_KEY_ID,
        keySecret: config.RAZORPAY_KEY_SECRET,
      })
    : null;

// Bookings' advances (docs/BOOKINGS.md §12) go to each business's own Razorpay, at this API:
// the real one, or the fake in mock-channels. Each business's keys are in its payment account.
const razorpayBaseUrl = config.RAZORPAY_API_BASE_URL ?? 'https://api.razorpay.com';

const core = {
  db,
  keyring,
  mailer,
  razorpay,
  razorpayBaseUrl,
  // Owners' emails link to the dashboard when the worker knows where it is.
  ...(config.DASHBOARD_URL ? { dashboardUrl: config.DASHBOARD_URL } : {}),
  telegramBaseUrl: config.TELEGRAM_API_BASE_URL,
  pepper: config.IDENTITY_HASH_PEPPER,
  privacyUrl: config.PRIVACY_POLICY_URL,
  pacer: createRedisPacer(redis),
  // Web chats: replies, echoes and "typing…" reach open connections as live events (D-064).
  live: createLivePublisher(redis),
  whatsapp: { graphBaseUrl: config.META_GRAPH_BASE_URL, apiVersion: config.META_GRAPH_API_VERSION },
  llm,
  ai: {
    model: config.LLM_MODEL_ANSWER,
    understandModel: config.LLM_MODEL_UNDERSTAND,
    reasoningEffort: config.LLM_REASONING_EFFORT,
    maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
    timeoutMs: config.LLM_TIMEOUT_MS,
  },
  embedding: {
    model: config.EMBEDDING_MODEL,
    dimensions: schema.EMBEDDING_DIMENSIONS,
    timeoutMs: config.LLM_TIMEOUT_MS,
  },
  // Websites are read from public addresses only, checked again on every redirect (T-07).
  fetcher: createSafeFetcher(),
  // Tools for the AI (Phase 5): Replyo's own and the plugins' (D-048). A broken plugin stops
  // the worker here, at start, rather than in a customer's chat.
  tools: createToolbox({
    plugins,
    logger,
    services: {
      keyring,
      pepper: config.IDENTITY_HASH_PEPPER,
      // Businesses' own order APIs: public addresses only, checked like websites (T-38).
      fetcher: createSafeFetcher(),
      ...(config.SHOPIFY_API_BASE_URL
        ? { shopify: { baseUrl: (shop: string) => `${config.SHOPIFY_API_BASE_URL}/${shop}` } }
        : {}),
      // A booking's payment link is made when the customer says yes (bookings' advances).
      payments: { razorpayBaseUrl },
    },
  }),
  logger,
};
// A model with no price still counts against daily budgets, at a deliberately high price; its
// costs show as unpriced. Add it to packages/llm/src/prices.ts.
for (const model of [
  config.LLM_MODEL_ANSWER,
  config.LLM_MODEL_UNDERSTAND,
  config.EMBEDDING_MODEL,
]) {
  if (!isPriced(model)) logger.warn({ model }, 'no price for this model: budgets count it high');
}
if (config.TELEGRAM_TRANSPORT === 'webhook' && !config.APP_BASE_URL) {
  logger.warn('APP_BASE_URL is not set: the webhook drift check compares only the path');
}
const workers = startJobWorkers({
  connection: redis,
  queues,
  core,
  aiDebounceMs: config.AI_REPLY_DEBOUNCE_MS,
  maintenance: { pool, ...(config.APP_BASE_URL ? { webhookBaseUrl: config.APP_BASE_URL } : {}) },
  logger,
});
shutdown.register({ name: 'job workers', close: () => workers.close() });

// Housekeeping on a schedule (ARCHITECTURE §3), the weekly website re-read included.
await scheduleMaintenance(queues);

let poller: TelegramPoller | undefined;
if (config.TELEGRAM_TRANSPORT === 'polling') {
  // Local development only; the config refuses polling in production (§18.4).
  poller = startTelegramPolling({
    pool,
    db,
    keyring,
    telegramBaseUrl: config.TELEGRAM_API_BASE_URL,
    enqueueEvent: (job) => enqueueEvent(queues, job),
    logger,
    // Stable across a container restart (same hostname, same pid), so a crashed worker that
    // comes back takes its bots back at once instead of waiting out its own lease.
    ownerId: `worker-${hostname()}-${process.pid}`,
  });
  shutdown.register({ name: 'telegram poller', close: () => poller!.stop() });
}

let shuttingDown = false;
const checks = [databaseReadinessCheck(pool, schemaVersion), redisReadinessCheck(redis)];

/** Tiny health endpoint for container health checks; bound to localhost only. */
async function handleHealth(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: object) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (req.method !== 'GET') return void send(405, { error: 'method_not_allowed' });
  if (req.url === '/healthz') return void send(200, { status: 'ok' });
  if (req.url === '/readyz') {
    if (shuttingDown) return void send(503, { status: 'shutting_down' });
    const result = await runReadinessChecks(checks);
    for (const failure of result.failures) {
      logger.warn({ check: failure.name, err: failure.error }, 'readiness check failed');
    }
    return void send(result.ready ? 200 : 503, {
      status: result.ready ? 'ready' : 'not_ready',
      checks: result.checks,
    });
  }
  send(404, { error: 'not_found' });
}

const healthServer: Server = createServer((req, res) => void handleHealth(req, res));
healthServer.listen(config.WORKER_HEALTH_PORT, '127.0.0.1', () => {
  logger.info(
    {
      health_port: config.WORKER_HEALTH_PORT,
      schema_version: schemaVersion,
      channels: CHANNEL_TYPES,
      telegram_transport: config.TELEGRAM_TRANSPORT,
      // Which AI answers — never the key.
      llm: {
        provider: llm.name,
        model: config.LLM_MODEL_ANSWER,
        embedding: config.EMBEDDING_MODEL,
      },
    },
    'worker ready',
  );
});

shutdown.register({
  name: 'health server',
  close: () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
});
shutdown.register({ name: 'readiness', close: () => void (shuttingDown = true) });
