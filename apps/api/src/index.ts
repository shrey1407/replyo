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
import { createLogger, flushErrorReports, initSentry, reportError } from '@replyo/observability';
import { createProducerConnection, createQueues, enqueueEvent } from '@replyo/queue';
import { createShutdown, redisReadinessCheck, sleep } from '@replyo/shared';
import { createApp } from './app.js';
import { webChat } from './chat/index.js';
import { createDashboard } from './dashboard/index.js';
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
// The dashboard's API under /api, and its live updates (Phase 4, docs/TRACKS.md track C).
const dashboard = createDashboard({ pool, db: createDb(pool), redis, queues, logger });

// The web chat (Phase 3): the public chat API under /v1, and the bubble's and link pages.
const web = webChat({ config, pool, redis, queues, logger, shutdown });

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
      keyring: createLocalKeyring(parseKeyring(config.ENCRYPTION_KEYS)),
      enqueueEvent: (job) => enqueueEvent(queues, job),
      logger,
    }),
    ...web.routers,
    dashboard.router,
  ],
  isShuttingDown: () => shuttingDown,
  onError: (err) => reportError(err),
});

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, schema_version: schemaVersion }, 'api listening');
});
// Longer than the load balancer's idle timeout (60 s), so it never reuses a closed connection.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

shutdown.register({ name: 'http server', close: () => closeServer(server) });
// Event streams and servers' `wait` calls end here, and new ones are refused, so nothing held
// open keeps the HTTP server from closing.
shutdown.register({ name: 'live streams', close: web.endStreams });
dashboard.attach(server);
// Closes before the HTTP server, so open WebSockets don't hold it up.
shutdown.register({ name: 'dashboard', close: () => dashboard.close() });
// /readyz says 503 first; a deployed instance then keeps serving for a few seconds, until the
// load balancer has seen it and stopped sending traffic, before anything closes.
const deployed = config.APP_ENV === 'staging' || config.APP_ENV === 'production';
shutdown.register({ name: 'drain', close: () => sleep(deployed ? 5_000 : 0) });
shutdown.register({ name: 'readiness', close: () => void (shuttingDown = true) });

/** Stops accepting connections and waits for in-flight requests to finish. */
function closeServer(httpServer: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    httpServer.close((err) => (err ? reject(err) : resolve()));
    httpServer.closeIdleConnections();
  });
}
