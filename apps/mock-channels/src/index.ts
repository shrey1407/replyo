import { loadMockChannelsConfig, loadOrExit } from '@replyo/config';
import { createLogger } from '@replyo/observability';
import { createShutdown } from '@replyo/shared';
import { createMockChannelsApp, FakeRazorpay } from './app.js';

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

// The fake Razorpay's hosted page must open in the developer's browser, and its webhooks must
// reach the api (both set in docker-compose.yml).
const razorpay = new FakeRazorpay(logger);
razorpay.publicBaseUrl = process.env.MOCK_CHANNELS_PUBLIC_URL ?? razorpay.publicBaseUrl;
if (process.env.MOCK_RAZORPAY_WEBHOOK_URL && process.env.MOCK_RAZORPAY_WEBHOOK_SECRET) {
  razorpay.webhook = {
    url: process.env.MOCK_RAZORPAY_WEBHOOK_URL,
    secret: process.env.MOCK_RAZORPAY_WEBHOOK_SECRET,
  };
}

const server = createMockChannelsApp(
  logger,
  undefined,
  undefined,
  undefined,
  undefined,
  razorpay,
).listen(config.MOCK_CHANNELS_PORT, () => {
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
