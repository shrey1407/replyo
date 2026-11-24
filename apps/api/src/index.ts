import type { Server } from 'node:http';
import { loadApiConfig, loadOrExit } from '@replyo/config';
import { createLocalKeyring, parseKeyring } from '@replyo/crypto';
import {
  assertAppRoleSafe,
  createDb,
  createPool,
  databaseReadinessCheck,
  defaultMigrationsDir,
  loadMigrations,
  requiredSchemaVersion,
} from '@replyo/db';
import { createLiveReader, createLiveSubscriber } from '@replyo/live';
import { createLogger, flushErrorReports, initSentry, reportError } from '@replyo/observability';
import {
  createProducerConnection,
  createQueues,
  createWorkerConnection,
  enqueueEvent,
} from '@replyo/queue';
import { createShutdown, redisReadinessCheck } from '@replyo/shared';
import { createApp } from './app.js';
import { createLiveStreams } from './chat/events.js';
import { createRateLimiter } from './chat/limits.js';
import { webPagesRouter } from './chat/pages.js';
import { chatRouter } from './chat/router.js';
import { createTurnstileVerifier } from './chat/turnstile.js';
import { telegramWebhookRouter } from './telegram-webhook.js';
import { whatsappWebhookRouter } from './whatsapp-webhook.js';

const config = loadOrExit(() => loadApiConfig());
const logger = createLogger({ service: 'api', level: config.LOG_LEVEL, env: config.APP_ENV });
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

// Handlers close in reverse order: stop HTTP first, then Redis, then the database,
// and flush error reports last (ARCHITECTURE §4.7).
const shutdown = createShutdown({ timeoutMs: 20_000, logger });
shutdown.listen();
shutdown.register({ name: 'error reports', close: () => flushErrorReports() });

const pool = createPool(config.DATABASE_URL, {
  applicationName: 'replyo-api',
  max: config.DATABASE_POOL_MAX,
  statementTimeoutMs: 5_000,
  onError: (err) => logger.error({ err }, 'database pool error'),
});
shutdown.register({ name: 'database', close: () => pool.end() });

// Refuse to start with a database role that would bypass Row-Level Security (D-039).
await assertAppRoleSafe(pool);
const schemaVersion = requiredSchemaVersion(await loadMigrations(defaultMigrationsDir()));

// Fails fast while Redis is down: webhooks are saved in Postgres first anyway (D-003).
const redis = createProducerConnection(config.REDIS_URL);
redis.on('error', (err) => logger.warn({ err }, 'redis connection error'));
shutdown.register({ name: 'redis', close: async () => void (await redis.quit()) });
const queues = createQueues(redis);
shutdown.register({ name: 'queues', close: () => queues.close() });

// Live events for web chats (D-064): one subscriber connection per process, shared by every
// open stream; the producer connection reads the streams.
const liveConnection = createWorkerConnection(config.REDIS_URL);
liveConnection.on('error', (err) => logger.warn({ err }, 'redis subscriber error'));
const liveSubscriber = createLiveSubscriber(liveConnection, {
  onError: (err) => logger.warn({ err }, 'live subscribe failed'),
});
shutdown.register({ name: 'live subscriber', close: () => liveSubscriber.close() });
const liveStreams = createLiveStreams();
const keyring = createLocalKeyring(parseKeyring(config.ENCRYPTION_KEYS));

let shuttingDown = false;
const app = createApp({
  logger,
  readinessChecks: [databaseReadinessCheck(pool, schemaVersion), redisReadinessCheck(redis)],
  routers: [
    telegramWebhookRouter({
      pool,
      db: createDb(pool),
      enqueueEvent: (job) => enqueueEvent(queues, job),
      logger,
    }),
    whatsappWebhookRouter({
      pool,
      db: createDb(pool),
      // Each business's app secret is stored encrypted (D-029, D-044).
      keyring,
      enqueueEvent: (job) => enqueueEvent(queues, job),
      logger,
    }),
    // The public chat API for the web (Phase 3, ARCHITECTURE §18.10).
    chatRouter({
      pool,
      db: createDb(pool),
      keyring,
      limiter: createRateLimiter(redis, (err) => logger.warn({ err }, 'rate limit check failed')),
      live: { reader: createLiveReader(redis), subscriber: liveSubscriber },
      streams: liveStreams,
      enqueueEvent: (job) => enqueueEvent(queues, job),
      verifyTurnstile: createTurnstileVerifier({ secretKey: config.TURNSTILE_SECRET_KEY }),
      logger,
      settings: {
        publicOrigin: new URL(config.APP_BASE_URL).origin,
        privacyUrl: config.PRIVACY_POLICY_URL,
        turnstileSiteKey: config.TURNSTILE_SITE_KEY,
        pepper: config.IDENTITY_HASH_PEPPER,
      },
    }),
    // The script-tag bubble's loader and iframe page, and the shareable link pages (D-068).
    webPagesRouter({
      pool,
      db: createDb(pool),
      logger,
      publicOrigin: new URL(config.APP_BASE_URL).origin,
    }),
  ],
  isShuttingDown: () => shuttingDown,
  onError: (err) => reportError(err),
});
// The visitor's IP for the abuse limits: this many proxies back in X-Forwarded-For.
app.set('trust proxy', config.TRUST_PROXY_HOPS);

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, schema_version: schemaVersion }, 'api listening');
});
// Longer than the load balancer's idle timeout (60 s), so it never reuses a closed connection.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

shutdown.register({ name: 'http server', close: () => closeServer(server) });
// Open event streams never finish by themselves: end them so the server can close; clients
// reconnect (to another instance) and resume from Last-Event-ID.
shutdown.register({ name: 'live streams', close: () => liveStreams.endAll() });
shutdown.register({ name: 'readiness', close: () => void (shuttingDown = true) });

/** Stops accepting connections and waits for in-flight requests to finish. */
function closeServer(httpServer: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    httpServer.close((err) => (err ? reject(err) : resolve()));
    httpServer.closeIdleConnections();
  });
}
