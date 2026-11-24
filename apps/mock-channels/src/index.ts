import { loadMockChannelsConfig, loadOrExit } from '@replyo/config';
import { createLogger } from '@replyo/observability';
import { createShutdown } from '@replyo/shared';
import { createMockChannelsApp } from './app.js';

const config = loadOrExit(() => loadMockChannelsConfig());
if (config.APP_ENV === 'staging' || config.APP_ENV === 'production') {
  // A fake provider must never run next to real customers.
  process.stderr.write('mock-channels runs only in local and test environments\n');
  process.exit(1);
}

const logger = createLogger({
  service: 'mock-channels',
  level: config.LOG_LEVEL,
  env: config.APP_ENV,
});

const shutdown = createShutdown({ timeoutMs: 5_000, logger });
shutdown.listen();

const server = createMockChannelsApp(logger).listen(config.MOCK_CHANNELS_PORT, () => {
  logger.info({ port: config.MOCK_CHANNELS_PORT }, 'mock channels listening');
});
shutdown.register({
  name: 'http server',
  close: () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections();
    }),
});
