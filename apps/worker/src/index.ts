import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { CHANNEL_TYPES } from '@replyo/channels';
import { loadOrExit, loadWorkerConfig } from '@replyo/config';
import {
  assertAppRoleSafe,
  createPool,
  databaseReadinessCheck,
  defaultMigrationsDir,
  loadMigrations,
  requiredSchemaVersion,
} from '@replyo/db';
import { createLogger, flushErrorReports, initSentry, reportError } from '@replyo/observability';
import { createShutdown, redisReadinessCheck, runReadinessChecks } from '@replyo/shared';
import { Redis } from 'ioredis';

/**
 * The background worker. Phase 0 is its skeleton: configuration, connections, health
 * checks and graceful shutdown. The queues (events, ai, outbound, …) arrive in Phase 1.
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

const redis = new Redis(config.REDIS_URL, {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 5_000,
});
redis.on('error', (err) => logger.warn({ err }, 'redis connection error'));
shutdown.register({ name: 'redis', close: async () => void (await redis.quit()) });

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
      dev_bots: config.DEV_TELEGRAM_BOT_TOKENS.length,
    },
    'worker ready (queues arrive in Phase 1)',
  );
});

shutdown.register({
  name: 'health server',
  close: () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
});
shutdown.register({ name: 'readiness', close: () => void (shuttingDown = true) });
