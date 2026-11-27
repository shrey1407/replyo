/**
 * The whole web chat for Playwright, in one process (Phase 3): a fresh database, the api (chat
 * API and web pages), the worker with the mock AI, two plain HTML pages that embed the bubble
 * (one on an allowed origin, one not), and the example shop (Next.js). Playwright starts it
 * (playwright.config.ts), and the tests read what it made from e2e/.stack.json.
 *
 * Phase 5's skills too: the worker's tools, the shop's orders for its pretend customers, a
 * lead-capture bot whose owner is emailed, and a mailbox (instead of Mailpit) the tests read.
 *
 * Needs PostgreSQL and Redis (docker compose up -d postgres redis), and built web pages, kit and
 * shop: pnpm --filter @replyo/web-chat build && pnpm build:kit && pnpm --filter @replyo/example-shop build
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from '../apps/api/src/app.js';
import { createLiveStreams } from '../apps/api/src/chat/events.js';
import { createRateLimiter } from '../apps/api/src/chat/limits.js';
import { findWebChatAssets, webPagesRouter } from '../apps/api/src/chat/pages.js';
import { chatRouter } from '../apps/api/src/chat/router.js';
import { startJobWorkers } from '../apps/worker/src/jobs.js';
import {
  createBot,
  createSafeFetcher,
  createToolbox,
  DEMO_ORDERS_CSV,
  importOrderCsv,
  setAlertEmail,
  webChat,
  type AlertMailer,
} from '../packages/core/src/index.js';
import { createLocalKeyring } from '../packages/crypto/src/index.js';
import {
  bootstrap,
  createDb,
  createPool,
  credentialsFromUrl,
  migrate,
  schema,
  withTenant,
} from '../packages/db/src/index.js';
import {
  createLivePublisher,
  createLiveReader,
  createLiveSubscriber,
} from '../packages/live/src/index.js';
import { MockLlmProvider } from '../packages/llm/src/index.js';
import { createLogger } from '../packages/observability/src/index.js';
import {
  createProducerConnection,
  createQueues,
  createWorkerConnection,
  enqueueEvent,
} from '../packages/queue/src/index.js';
import { uuidv7 } from '../packages/shared/src/index.js';
import { TEST_DATABASE, TEST_REDIS_URL, testUrls } from './support.js';

// Track A's range (docs/TRACKS.md): the main checkout's stack holds 3000, 3001, 4010 and 5173.
export const PORTS = {
  api: 3110,
  allowedPage: 3111,
  blockedPage: 3112,
  mailbox: 3113,
  shop: 3120,
} as const;
const host = '127.0.0.1';
const origin = (port: number) => `http://${host}:${port}`;
const root = fileURLToPath(new URL('..', import.meta.url));
const logger = createLogger({ service: 'e2e', level: 'warn' });

// A database of its own (this worktree's test database + _e2e_web), made fresh on every run.
// The dashboard's Playwright stack has its own (_e2e_dash): the two can run side by side.
const database = `${TEST_DATABASE}_e2e_web`;
const inDatabase = (url: string) => url.replace(/\/[^/]+$/, `/${database}`);
const admin = createPool(testUrls.admin, {
  applicationName: 'replyo-e2e-setup',
  max: 1,
  onError: () => {},
});
await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await admin.end();
await bootstrap({
  adminUrl: testUrls.admin,
  database,
  roles: {
    migrator: credentialsFromUrl(testUrls.migrator),
    app: credentialsFromUrl(testUrls.app),
    ops: credentialsFromUrl(testUrls.ops),
  },
  log: { info: () => undefined },
});
await migrate(inDatabase(testUrls.migrator), { log: { info: () => undefined } });

const pool = createPool(inDatabase(testUrls.app), {
  applicationName: 'replyo-e2e',
  max: 10,
  onError: (err) => logger.error({ err }, 'database pool error'),
});
const db = createDb(pool);
const keyring = createLocalKeyring(new Map([[1, randomBytes(32)]]));

// One live bot, the shop's, with its web origins, a publishable key and an identity secret.
const tenantId = uuidv7();
await withTenant(db, tenantId, (tx) =>
  tx.insert(schema.tenants).values({ id: tenantId, name: 'Kurta Corner' }),
);
const bot = await createBot(db, tenantId, {
  name: 'Kurta Corner',
  template: 'support',
  handle: `kurta-corner-${randomBytes(3).toString('hex')}`,
  description: 'Kurta Corner sells handmade cotton kurtas, delivered across India in 3-5 days.',
});
await webChat.updateWebOrigins(db, tenantId, bot.id, {
  add: [origin(PORTS.shop), origin(PORTS.allowedPage)],
});
const { key: publishableKey } = await webChat.createApiKey(db, tenantId, bot.id, {
  kind: 'publishable',
  name: 'e2e',
});
const { secret: identitySecret } = await webChat.rotateIdentitySecret(
  db,
  keyring,
  tenantId,
  bot.id,
);

// The shop's orders, for the example shop's pretend customers (examples/shop/lib/users.ts):
// a logged-in customer's "where is my order?" needs no phone step (Phase 5). Customers are kept
// as keyed hashes, with the worker's pepper (D-083).
const pepper = 'e2e-pepper-0123456789-0123456789-abcdef';
await importOrderCsv(db, tenantId, Buffer.from(DEMO_ORDERS_CSV), { pepper });

// A lead-capture bot in an account of its own, for its link page; its owner is emailed about
// every new lead (D-087, D-088).
const leadAccount = uuidv7();
await withTenant(db, leadAccount, (tx) =>
  tx.insert(schema.tenants).values({ id: leadAccount, name: 'Spoken English Academy' }),
);
const leadBot = await createBot(db, leadAccount, {
  name: 'Spoken English Academy',
  template: 'leads',
  handle: `english-academy-${randomBytes(3).toString('hex')}`,
  description: 'Spoken English Academy runs weekday and weekend batches in Bengaluru.',
});
await setAlertEmail(db, leadAccount, leadBot.id, 'owner@academy.example');

// Owner emails stay here instead of going to Mailpit; the mailbox below lists them.
const sentEmails: Parameters<AlertMailer['send']>[0][] = [];
const mailer: AlertMailer = {
  send(email) {
    sentEmails.push(email);
    return Promise.resolve();
  },
};

// Redis, under prefixes of this run's own.
const prefix = `e2e-${randomBytes(4).toString('hex')}`;
const redis = createProducerConnection(TEST_REDIS_URL);
const workerRedis = createWorkerConnection(TEST_REDIS_URL);
const subscriberRedis = createWorkerConnection(TEST_REDIS_URL);
const queues = createQueues(redis, prefix);
const live = createLivePublisher(workerRedis, { prefix });

// The worker, with the free mock AI, its tools, and a short burst pause.
const workers = startJobWorkers({
  connection: workerRedis,
  queues,
  core: {
    db,
    keyring,
    telegramBaseUrl: 'http://127.0.0.1:9',
    pepper,
    privacyUrl: 'https://replyo.example/privacy',
    llm: new MockLlmProvider(),
    ai: { model: 'gpt-5-mini', maxOutputTokens: 800, timeoutMs: 5_000 },
    embedding: { model: 'text-embedding-3-small', dimensions: 1536, timeoutMs: 5_000 },
    fetcher: createSafeFetcher(),
    tools: createToolbox({ logger, services: { keyring, pepper } }),
    mailer,
    live,
    logger,
  },
  aiDebounceMs: 200,
  // The housekeeping job, which sends owner emails (scheduled below).
  maintenance: { pool },
  logger,
});
// Every second here rather than every minute, so a new lead's email goes out at once.
await queues.maintenance.upsertJobScheduler(
  'skills-housekeeping',
  { every: 1_000 },
  { name: 'skills-housekeeping' },
);

// The api: the chat API and the web pages.
if (!findWebChatAssets())
  throw new Error('Build the web pages first: pnpm --filter @replyo/web-chat build');
const streams = createLiveStreams();
const app = createApp({
  logger,
  readinessChecks: [],
  routers: [
    chatRouter({
      pool,
      db,
      keyring,
      limiter: createRateLimiter(redis),
      live: {
        reader: createLiveReader(redis, { prefix }),
        subscriber: createLiveSubscriber(subscriberRedis, { prefix }),
      },
      streams,
      enqueueEvent: (job) => enqueueEvent(queues, job),
      verifyTurnstile: () => Promise.resolve(false),
      logger,
      settings: {
        publicOrigin: origin(PORTS.api),
        privacyUrl: 'https://replyo.example/privacy',
        turnstileSiteKey: '1x00000000000000000000AA',
        pepper,
        limitPrefix: prefix,
        limits: { sessionsPerIpPerMinute: 1_000, messagesPerIpPerMinute: 1_000 },
      },
    }),
    webPagesRouter({ pool, db, logger, publicOrigin: origin(PORTS.api) }),
  ],
});
const listen = (server: Server, port: number) =>
  new Promise<void>((resolve) => server.listen(port, host, () => resolve()));
const api = createServer(app);
await listen(api, PORTS.api);

// Two plain HTML pages that embed the bubble with a script tag: one on an allowed origin.
const plainPage = (title: string) =>
  createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>` +
        `<script src="${origin(PORTS.api)}/v1/bubble.js" data-key="${publishableKey}" async></script>` +
        '</body></html>',
    );
  });
const allowedPage = plainPage('A plain page');
const blockedPage = plainPage('A copycat page');
await listen(allowedPage, PORTS.allowedPage);
await listen(blockedPage, PORTS.blockedPage);

// The mailbox: the owner emails the worker sent, as JSON.
const mailbox = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(sentEmails));
});
await listen(mailbox, PORTS.mailbox);

writeFileSync(
  new URL('../e2e/.stack.json', import.meta.url),
  JSON.stringify(
    {
      api: origin(PORTS.api),
      shop: origin(PORTS.shop),
      allowedPage: origin(PORTS.allowedPage),
      blockedPage: origin(PORTS.blockedPage),
      handle: bot.handle,
      publishableKey,
      leadHandle: leadBot.handle,
      leadAccount,
      mailbox: origin(PORTS.mailbox),
    },
    null,
    2,
  ),
);

// The example shop, last: Playwright waits for it.
const shop: ChildProcess = spawn(
  'pnpm',
  [
    '--dir',
    'examples/shop',
    'exec',
    'next',
    'start',
    '--port',
    String(PORTS.shop),
    '--hostname',
    host,
  ],
  {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: '1',
      REPLYO_API_URL: origin(PORTS.api),
      REPLYO_PUBLISHABLE_KEY: publishableKey,
      REPLYO_IDENTITY_SECRET: identitySecret,
    },
  },
);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  shop.kill('SIGTERM');
  streams.endAll();
  for (const server of [api, allowedPage, blockedPage, mailbox]) {
    server.closeAllConnections();
    server.close();
  }
  await workers.close();
  await queues.maintenance.removeJobScheduler('skills-housekeeping').catch(() => undefined);
  await queues.close();
  redis.disconnect();
  workerRedis.disconnect();
  subscriberRedis.disconnect();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
shop.on('exit', (code) => {
  if (!stopping) {
    logger.error({ code }, 'the example shop stopped (did you build it?)');
    void stop();
  }
});
