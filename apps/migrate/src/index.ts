import { parseArgs } from 'node:util';
import { loadMigrateConfig, loadOrExit, TELEGRAM_TOKEN_PATTERN } from '@replyo/config';
import { connectTelegramBot, TelegramConnectError } from '@replyo/core';
import { createLocalKeyring, parseKeyring, randomToken } from '@replyo/crypto';
import {
  bootstrap,
  createDb,
  createPool,
  credentialsFromUrl,
  DEMO_TENANTS,
  getSchemaVersion,
  defaultMigrationsDir,
  loadMigrations,
  migrate,
  requiredSchemaVersion,
  seedDemoData,
  type Db,
} from '@replyo/db';
import { createLogger } from '@replyo/observability';

/**
 * Database and setup CLI (D-041):
 *   bootstrap         roles, database, extensions — needs DATABASE_ADMIN_URL (run rarely)
 *   migrate           applies pending migrations as replyo_migrator (every deploy)
 *   seed              demo businesses and their Telegram bots — local and test only
 *   status            applied vs required schema version
 *   all               bootstrap (if an admin URL is set) → migrate → seed (local/test only)
 *   connect-telegram  connects a bot to a business; the token is read from the
 *                     TELEGRAM_BOT_TOKEN variable, never from the command line, so it
 *                     doesn't end up in shell history or process listings
 */

const COMMANDS = ['bootstrap', 'migrate', 'seed', 'status', 'all', 'connect-telegram'] as const;
type Command = (typeof COMMANDS)[number];

const isCommand = (value: string): value is Command =>
  (COMMANDS as readonly string[]).includes(value);
const command = process.argv[2] ?? 'all';
if (!isCommand(command)) {
  process.stderr.write(`usage: migrate <${COMMANDS.join('|')}>\n`);
  process.exit(2);
}

const config = loadOrExit(() => loadMigrateConfig());
const logger = createLogger({ service: 'migrate', level: config.LOG_LEVEL, env: config.APP_ENV });
const seedAllowed = config.APP_ENV === 'local' || config.APP_ENV === 'test';

/** Bots the seed creates on the fake Telegram when no real dev tokens are set. */
const FAKE_BOT_IDS = [7_000_000_001, 7_000_000_002];
const isRealTelegram = (baseUrl: string) => new URL(baseUrl).hostname === 'api.telegram.org';

async function withAppDb<T>(work: (db: Db) => Promise<T>): Promise<T> {
  if (!config.DATABASE_URL) throw new Error(`${command} needs DATABASE_URL (the app role)`);
  const pool = createPool(config.DATABASE_URL, {
    applicationName: `replyo-${command}`,
    max: 1,
    onError: (err) => logger.error({ err }, 'database pool error'),
  });
  try {
    return await work(createDb(pool));
  } finally {
    await pool.end();
  }
}

function botSettings() {
  if (!config.ENCRYPTION_KEYS || !config.PRIVACY_POLICY_URL) {
    throw new Error('connecting bots needs ENCRYPTION_KEYS and PRIVACY_POLICY_URL');
  }
  return {
    keyring: createLocalKeyring(parseKeyring(config.ENCRYPTION_KEYS)),
    privacyUrl: config.PRIVACY_POLICY_URL,
    telegramBaseUrl: config.TELEGRAM_API_BASE_URL,
  };
}

async function runBootstrap(): Promise<void> {
  const { DATABASE_ADMIN_URL, DATABASE_URL, DATABASE_OPS_URL } = config;
  if (!DATABASE_ADMIN_URL || !DATABASE_URL || !DATABASE_OPS_URL) {
    throw new Error('bootstrap needs DATABASE_ADMIN_URL, DATABASE_URL and DATABASE_OPS_URL');
  }
  const migrator = credentialsFromUrl(config.DATABASE_MIGRATOR_URL);
  const app = credentialsFromUrl(DATABASE_URL);
  const ops = credentialsFromUrl(DATABASE_OPS_URL);
  if (app.database !== migrator.database || ops.database !== migrator.database) {
    throw new Error(
      'DATABASE_URL, DATABASE_OPS_URL and DATABASE_MIGRATOR_URL must name the same database',
    );
  }
  await bootstrap({
    adminUrl: DATABASE_ADMIN_URL,
    database: migrator.database,
    roles: { migrator, app, ops },
    log: logger,
  });
}

async function runMigrate(): Promise<void> {
  const { applied } = await migrate(config.DATABASE_MIGRATOR_URL, { log: logger });
  logger.info(
    { applied },
    applied.length > 0 ? 'migrations applied' : 'database already up to date',
  );
}

/**
 * Demo businesses, plus one Telegram bot each: your real dev bots when
 * DEV_TELEGRAM_BOT_TOKENS is set, otherwise fake bots on the fake Telegram.
 */
async function runSeed(): Promise<void> {
  if (!seedAllowed) throw new Error('seed runs only when APP_ENV is local or test');
  await withAppDb(async (db) => {
    await seedDemoData(db);
    logger.info({ tenants: DEMO_TENANTS.map((t) => `${t.name} (${t.id})`) }, 'demo data ready');

    const real = config.DEV_TELEGRAM_BOT_TOKENS;
    if (real.length > 0 && !isRealTelegram(config.TELEGRAM_API_BASE_URL)) {
      // Otherwise your real bot "connects" to the fake Telegram and your phone gets nothing.
      throw new Error(
        'DEV_TELEGRAM_BOT_TOKENS is set, so also set TELEGRAM_API_BASE_URL=https://api.telegram.org',
      );
    }
    const fake = real.length === 0 && !isRealTelegram(config.TELEGRAM_API_BASE_URL);
    // Fake tokens are made up on the spot: nothing token-shaped is ever written to a file.
    const tokens = fake ? FAKE_BOT_IDS.map((id) => `${id}:AA${randomToken(25)}`) : real;
    if (tokens.length === 0) {
      logger.info('no dev bots: set DEV_TELEGRAM_BOT_TOKENS to talk to your bots on Telegram');
      return;
    }
    if (tokens.length > DEMO_TENANTS.length) {
      throw new Error(`DEV_TELEGRAM_BOT_TOKENS has more than ${DEMO_TENANTS.length} tokens`);
    }
    const settings = botSettings();
    for (const [i, token] of tokens.entries()) {
      const tenant = DEMO_TENANTS[i]!;
      const bot = await connectTelegramBot({
        ...settings,
        db,
        tenantId: tenant.id,
        token,
        transport: 'polling',
      });
      logger.info(
        { business: tenant.name, bot: `@${bot.username}`, bot_id: bot.botUserId, fake },
        'dev bot connected',
      );
    }
  });
}

async function runConnectTelegram(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: { tenant: { type: 'string' }, transport: { type: 'string' } },
  });
  const token = process.env.TELEGRAM_BOT_TOKEN ?? '';
  delete process.env.TELEGRAM_BOT_TOKEN;
  const transport = values.transport ?? config.TELEGRAM_TRANSPORT;
  if (!values.tenant || (transport !== 'webhook' && transport !== 'polling')) {
    throw new Error(
      'usage: TELEGRAM_BOT_TOKEN=… migrate connect-telegram --tenant <id> [--transport webhook|polling]',
    );
  }
  if (!TELEGRAM_TOKEN_PATTERN.test(token)) {
    throw new Error('set TELEGRAM_BOT_TOKEN to the token from @BotFather');
  }
  if (transport === 'webhook' && !config.APP_BASE_URL) {
    throw new Error('webhook mode needs APP_BASE_URL (the public address of the api)');
  }
  await withAppDb(async (db) => {
    const bot = await connectTelegramBot({
      ...botSettings(),
      db,
      tenantId: values.tenant!,
      token,
      transport,
      webhookBaseUrl: config.APP_BASE_URL,
    });
    logger.info({ bot: `@${bot.username}`, channel_id: bot.channelId, transport }, 'bot connected');
  });
}

async function runStatus(): Promise<void> {
  const pool = createPool(config.DATABASE_MIGRATOR_URL, {
    applicationName: 'replyo-migrate-status',
    max: 1,
    onError: (err) => logger.error({ err }, 'database pool error'),
  });
  try {
    const applied = await getSchemaVersion(pool);
    const required = requiredSchemaVersion(await loadMigrations(defaultMigrationsDir()));
    logger.info({ applied, required, up_to_date: applied >= required }, 'schema status');
  } finally {
    await pool.end();
  }
}

try {
  switch (command) {
    case 'bootstrap':
      await runBootstrap();
      break;
    case 'migrate':
      await runMigrate();
      break;
    case 'seed':
      await runSeed();
      break;
    case 'status':
      await runStatus();
      break;
    case 'connect-telegram':
      await runConnectTelegram();
      break;
    case 'all':
      if (config.DATABASE_ADMIN_URL) await runBootstrap();
      else logger.info('DATABASE_ADMIN_URL not set, skipping bootstrap');
      await runMigrate();
      if (seedAllowed) await runSeed();
      break;
  }
} catch (err) {
  if (err instanceof TelegramConnectError) {
    logger.error({ code: err.code }, err.message);
  } else {
    logger.error({ err }, `${command} failed`);
  }
  process.exitCode = 1;
}
