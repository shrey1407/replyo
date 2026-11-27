/**
 * Runs the dashboard and everything behind it on this track's own ports and database, for
 * Playwright and for trying the dashboard by hand (docs/TRACKS.md: track C uses 3200–3299 and
 * `<test database>_e2e_dash`, never `replyo`):
 *
 *   3200  dashboard (Vite, which passes /api and the WebSocket on to the api)
 *   3201  api        3202  fake Telegram and WhatsApp        3203  worker health
 *
 * Redis database 12 keeps its queues and rate limits apart from the main stack's; email goes to
 * the shared Mailpit (http://localhost:8025). `--fresh` starts from an empty database.
 *
 *   node --import tsx apps/dashboard/e2e/stack.ts [--fresh]
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createMockChannelsApp, FakeRazorpay } from '../../mock-channels/src/app.js';
import { bootstrap, credentialsFromUrl, migrate } from '../../../packages/db/src/index.js';
import { createLogger } from '../../../packages/observability/src/index.js';
import { E2E, e2eEnv } from './env.js';
import { createProducerConnection } from '../../../packages/queue/src/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const quiet = { info: () => undefined };

async function prepareDatabase(fresh: boolean) {
  if (fresh) {
    const admin = new pg.Client({ connectionString: E2E.urls.admin });
    await admin.connect();
    try {
      await admin.query(
        `DROP DATABASE IF EXISTS ${admin.escapeIdentifier(E2E.database)} WITH (FORCE)`,
      );
    } finally {
      await admin.end();
    }
  }
  await bootstrap({
    adminUrl: E2E.urls.admin,
    database: E2E.database,
    roles: {
      migrator: credentialsFromUrl(E2E.urls.migrator),
      app: credentialsFromUrl(E2E.urls.app),
      ops: credentialsFromUrl(E2E.urls.ops),
    },
    log: quiet,
  });
  await migrate(E2E.urls.migrator, { log: quiet });
}

const children: ChildProcess[] = [];
const servers: Server[] = [];

function start(name: string, command: string, args: string[], cwd = root) {
  const child = spawn(command, args, { cwd, env: e2eEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (chunk: Buffer) =>
    chunk
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((line) => `[${name}] ${line}\n`)
      .join('');
  child.stdout.on('data', (chunk: Buffer) => process.stdout.write(prefix(chunk)));
  child.stderr.on('data', (chunk: Buffer) => process.stderr.write(prefix(chunk)));
  child.on('exit', (code) => {
    if (!stopping) {
      process.stderr.write(`[${name}] exited (${code ?? 'signal'}); stopping everything\n`);
      stop(1);
    }
  });
  children.push(child);
}

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  setTimeout(() => process.exit(code), 3_000).unref();
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

await prepareDatabase(process.argv.includes('--fresh'));
if (process.argv.includes('--fresh')) {
  // Rate limits and queues from earlier runs go too: Redis database 12 is this stack's own
  // (docs/TRACKS.md), so sign-ups in every run start without the bot check.
  const redis = createProducerConnection(E2E.redis);
  await new Promise((resolve) => redis.once('ready', resolve));
  await redis.flushdb();
  redis.disconnect();
}

// The fakes run in this process, bound to localhost only.
// The fake Razorpay's page opens in the test browser; its signed webhooks go to the api.
const razorpay = new FakeRazorpay();
razorpay.publicBaseUrl = `http://127.0.0.1:${E2E.ports.channels}`;
razorpay.webhook = {
  url: `http://127.0.0.1:${E2E.ports.api}/webhooks/razorpay`,
  secret: E2E.razorpayWebhookSecret,
};
const fakeChannels = await new Promise<Server>((resolve) => {
  const server = createMockChannelsApp(
    createLogger({ service: 'mock-channels', level: 'warn' }),
    undefined,
    undefined,
    undefined,
    undefined,
    razorpay,
  ).listen(E2E.ports.channels, '127.0.0.1', () => resolve(server));
});
servers.push(fakeChannels);

const tsx = ['--import', 'tsx'];
start('api', process.execPath, [...tsx, 'apps/api/src/index.ts']);
start('worker', process.execPath, [...tsx, 'apps/worker/src/index.ts']);
start('dashboard', 'pnpm', ['exec', 'vite', '--logLevel', 'warn'], `${root}apps/dashboard`);
process.stdout.write(
  `Track C stack starting: dashboard http://127.0.0.1:${E2E.ports.dashboard} (database ${E2E.database})\n`,
);
