import type { Server } from 'node:http';
import { loadApiConfig, loadOrExit } from '@replyo/config';
import {
  assertAppRoleSafe,
  createPool,
  databaseReadinessCheck,
  defaultMigrationsDir,
  loadMigrations,
  requiredSchemaVersion,
} from '@replyo/db';
import { createLogger, flushErrorReports, initSentry, reportError } from '@replyo/observability';
import { createShutdown, redisReadinessCheck } from '@replyo/shared';
import { Redis } from 'ioredis';
import { createApp } from './app.js';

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

const redis = new Redis(config.REDIS_URL, {
  // Fail fast while disconnected, so /readyz reports it instead of hanging.
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 5_000,
});
redis.on('error', (err) => logger.warn({ err }, 'redis connection error'));
shutdown.register({ name: 'redis', close: async () => void (await redis.quit()) });

let shuttingDown = false;
const app = createApp({
  logger,
  readinessChecks: [databaseReadinessCheck(pool, schemaVersion), redisReadinessCheck(redis)],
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
shutdown.register({ name: 'readiness', close: () => void (shuttingDown = true) });

/** Stops accepting connections and waits for in-flight requests to finish. */
function closeServer(httpServer: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    httpServer.close((err) => (err ? reject(err) : resolve()));
    httpServer.closeIdleConnections();
  });
}
