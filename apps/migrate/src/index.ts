import { parseArgs } from 'node:util';
import type pg from 'pg';
import { loadMigrateConfig, loadOrExit, TELEGRAM_TOKEN_PATTERN } from '@replyo/config';
import {
  BotError,
  createToolbox,
  connectTelegramBot,
  connectWhatsAppNumber,
  resolveBotHandle,
  seedDemoContent,
  seedDemoSkills,
  SourceError,
  TelegramConnectError,
  WhatsAppConnectError,
} from '@replyo/core';
import { randomBytes } from 'node:crypto';
import { createLocalKeyring, parseKeyring, randomToken } from '@replyo/crypto';
import {
  bootstrap,
  createDb,
  createPool,
  credentialsFromUrl,
  DEMO_BOTS,
  DEMO_TENANTS,
  getSchemaVersion,
  defaultMigrationsDir,
  loadMigrations,
  migrate,
  requiredSchemaVersion,
  schema,
  seedDemoData,
  type Db,
} from '@replyo/db';
import { createOpenAiProvider, MockLlmProvider, withCircuitBreaker } from '@replyo/llm';
import { createLogger } from '@replyo/observability';
import { plugins } from '@replyo/plugins';
import { ADMIN_COMMANDS, AdminUsageError, isAdminCommand, runAdminCommand } from './admin.js';
import {
  isManageCommand,
  MANAGE_COMMANDS,
  queueReads,
  runManageCommand,
  UsageError,
} from './manage.js';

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
 *   connect-whatsapp  connects a WhatsApp number (bring-your-own, D-029); the access token and
 *                     app secret come from WHATSAPP_ACCESS_TOKEN and WHATSAPP_APP_SECRET
 *   bots, bot:…, content:…   bots and their content, until the dashboard (manage.ts, D-055)
 *   admin:…           Replyo's operators: accounts, usage, suspending, two-step resets — as
 *                     the operator role, every use logged (admin.ts, D-109)
 */

const COMMANDS = [
  'bootstrap',
  'migrate',
  'seed',
  'status',
  'all',
  'connect-telegram',
  'connect-whatsapp',
  ...MANAGE_COMMANDS,
  ...ADMIN_COMMANDS,
] as const;
type Command = (typeof COMMANDS)[number];

const isCommand = (value: string): value is Command =>
  (COMMANDS as readonly string[]).includes(value);
const command = process.argv[2] ?? 'all';
if (!isCommand(command)) {
  process.stderr.write(`usage: migrate <${COMMANDS.join('|')}> …\n`);
  process.exit(2);
}

const config = loadOrExit(() => loadMigrateConfig());
const logger = createLogger({ service: 'migrate', level: config.LOG_LEVEL, env: config.APP_ENV });
const seedAllowed = config.APP_ENV === 'local' || config.APP_ENV === 'test';

/** Bots the seed creates on the fake Telegram when no real dev tokens are set. */
const FAKE_BOT_IDS = [7_000_000_001, 7_000_000_002];
const isRealTelegram = (baseUrl: string) => new URL(baseUrl).hostname === 'api.telegram.org';
const isRealMeta = (baseUrl: string) => new URL(baseUrl).hostname === 'graph.facebook.com';
/** The demo store's number on the fake WhatsApp (mock-channels). */
const FAKE_WHATSAPP = { phoneNumberId: '700000000001', wabaId: '800000000001' };

async function withAppDb<T>(work: (db: Db, pool: pg.Pool) => Promise<T>): Promise<T> {
  if (!config.DATABASE_URL) throw new Error(`${command} needs DATABASE_URL (the app role)`);
  const pool = createPool(config.DATABASE_URL, {
    applicationName: `replyo-${command}`,
    max: 1,
    onError: (err) => logger.error({ err }, 'database pool error'),
  });
  try {
    return await work(createDb(pool), pool);
  } finally {
    await pool.end();
  }
}

/** The operator role (D-039, D-109): sees every account; only the admin commands use it. */
async function withOpsPool<T>(work: (pool: pg.Pool) => Promise<T>): Promise<T> {
  if (!config.DATABASE_OPS_URL)
    throw new Error(`${command} needs DATABASE_OPS_URL (the operator role)`);
  const pool = createPool(config.DATABASE_OPS_URL, {
    applicationName: `replyo-${command}`,
    max: 1,
    onError: (err) => logger.error({ err }, 'database pool error'),
  });
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

/** A bot by its public handle (the demo bots: demo-store, demo-clinic). */
async function botByHandle(pool: pg.Pool, handle: string | undefined) {
  const bot = handle ? await resolveBotHandle(pool, handle) : undefined;
  if (!bot) throw new Error(`no bot with the handle "${handle ?? ''}"`);
  return bot;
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
    // Something for the demo bots to answer from; the worker reads it once it starts.
    const content = await seedDemoContent(db);
    if (content.length > 0) {
      const queued = await queueReads(config.REDIS_URL, content);
      logger.info({ sources: content.length, queued }, 'demo content added');
    }
    await seedFakeWhatsApp(db);
    // What the demo bots' skills need (Phase 5): opening hours, Demo Store's catalog and the
    // example shop's orders, and where Demo Academy's leads are emailed.
    const skills = await seedDemoSkills(db, { pepper: config.IDENTITY_HASH_PEPPER });
    if (skills.length > 0) logger.info({ bots: skills }, 'demo skills set up');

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
    if (tokens.length > DEMO_BOTS.length) {
      throw new Error(`DEV_TELEGRAM_BOT_TOKENS has more than ${DEMO_BOTS.length} tokens`);
    }
    const settings = botSettings();
    for (const [i, token] of tokens.entries()) {
      const demo = DEMO_BOTS[i]!;
      const bot = await connectTelegramBot({
        ...settings,
        db,
        tenantId: demo.tenantId,
        botId: demo.id,
        token,
        transport: 'polling',
      });
      logger.info(
        { bot: demo.handle, telegram: `@${bot.username}`, bot_id: bot.botUserId, fake },
        'dev bot connected',
      );
    }
  });
}

/**
 * Locally, Demo Store also gets a WhatsApp number on the fake WhatsApp (D-034: WhatsApp is
 * proven with fakes). Its credentials are made up on the spot, and the fake is told where to
 * deliver — as the owner would in Meta's dashboard. Skipped against real Meta.
 */
async function seedFakeWhatsApp(db: Db): Promise<void> {
  if (isRealMeta(config.META_GRAPH_BASE_URL)) return;
  if (!config.APP_BASE_URL) {
    logger.info('no APP_BASE_URL: the fake WhatsApp number is not connected');
    return;
  }
  const appSecret = randomBytes(16).toString('hex');
  const connected = await connectWhatsAppNumber({
    ...botSettings(),
    db,
    graphBaseUrl: config.META_GRAPH_BASE_URL,
    apiVersion: config.META_GRAPH_API_VERSION,
    tenantId: DEMO_BOTS[0].tenantId,
    botId: DEMO_BOTS[0].id,
    ...FAKE_WHATSAPP,
    accessToken: `fake-${randomToken(24)}`,
    appSecret,
  });
  const control = new URL(
    `/_control/whatsapp/${FAKE_WHATSAPP.phoneNumberId}/webhook`,
    config.META_GRAPH_BASE_URL,
  );
  // The api isn't up yet while migrations run, so the fake skips Meta's handshake here.
  const res = await fetch(control, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: `${config.APP_BASE_URL.replace(/\/+$/, '')}${connected.webhookPath}`,
      appSecret,
      verifyToken: connected.verifyToken,
      skipVerification: true,
    }),
  });
  if (!res.ok) throw new Error(`the fake WhatsApp refused the webhook (HTTP ${res.status})`);
  logger.info(
    { bot: DEMO_BOTS[0].handle, phone: connected.displayPhone, fake: true },
    'dev WhatsApp number connected',
  );
}

/**
 * Connects a real WhatsApp number, for the one-day live check (D-034) or a business. Prints the
 * webhook path and the verify token to paste into the Meta app's webhook settings.
 */
async function runConnectWhatsApp(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      bot: { type: 'string' },
      'phone-number-id': { type: 'string' },
      'waba-id': { type: 'string' },
    },
  });
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN ?? '';
  const appSecret = process.env.WHATSAPP_APP_SECRET ?? '';
  delete process.env.WHATSAPP_ACCESS_TOKEN;
  delete process.env.WHATSAPP_APP_SECRET;
  if (!values.bot || !values['phone-number-id'] || !values['waba-id']) {
    throw new Error(
      'usage: WHATSAPP_ACCESS_TOKEN=… WHATSAPP_APP_SECRET=… migrate connect-whatsapp --bot <handle> --phone-number-id <id> --waba-id <id>',
    );
  }
  await withAppDb(async (db, pool) => {
    const bot = await botByHandle(pool, values.bot);
    const connected = await connectWhatsAppNumber({
      ...botSettings(),
      db,
      graphBaseUrl: config.META_GRAPH_BASE_URL,
      apiVersion: config.META_GRAPH_API_VERSION,
      tenantId: bot.tenantId,
      botId: bot.botId,
      phoneNumberId: values['phone-number-id']!,
      wabaId: values['waba-id']!,
      accessToken,
      appSecret,
    });
    // Shown once, on purpose: the owner pastes both into Meta. Only the token's hash is kept.
    process.stdout.write(
      `\nConnected ${connected.displayPhone} (${connected.verifiedName}).\n` +
        `In your Meta app, set the webhook to:\n  ${config.APP_BASE_URL ?? '<your api URL>'}${connected.webhookPath}\n` +
        `with this verify token:\n  ${connected.verifyToken}\n` +
        'and subscribe to the "messages" field.\n\n',
    );
  });
}

async function runConnectTelegram(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: { bot: { type: 'string' }, transport: { type: 'string' } },
  });
  const token = process.env.TELEGRAM_BOT_TOKEN ?? '';
  delete process.env.TELEGRAM_BOT_TOKEN;
  const transport = values.transport ?? config.TELEGRAM_TRANSPORT;
  if (!values.bot || (transport !== 'webhook' && transport !== 'polling')) {
    throw new Error(
      'usage: TELEGRAM_BOT_TOKEN=… migrate connect-telegram --bot <handle> [--transport webhook|polling]',
    );
  }
  if (!TELEGRAM_TOKEN_PATTERN.test(token)) {
    throw new Error('set TELEGRAM_BOT_TOKEN to the token from @BotFather');
  }
  if (transport === 'webhook' && !config.APP_BASE_URL) {
    throw new Error('webhook mode needs APP_BASE_URL (the public address of the api)');
  }
  await withAppDb(async (db, pool) => {
    const target = await botByHandle(pool, values.bot);
    const bot = await connectTelegramBot({
      ...botSettings(),
      db,
      tenantId: target.tenantId,
      botId: target.botId,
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
    case 'connect-whatsapp':
      await runConnectWhatsApp();
      break;
    case 'all':
      if (config.DATABASE_ADMIN_URL) await runBootstrap();
      else logger.info('DATABASE_ADMIN_URL not set, skipping bootstrap');
      await runMigrate();
      if (seedAllowed) await runSeed();
      break;
    default:
      if (isAdminCommand(command)) {
        await runAdminCommand(command, process.argv.slice(3), {
          withOpsPool,
          out: (line) => void process.stdout.write(`${line}\n`),
        });
        break;
      }
      if (isManageCommand(command)) {
        await runManageCommand(command, process.argv.slice(3), {
          appEnv: config.APP_ENV,
          withAppDb,
          redisUrl: config.REDIS_URL,
          out: (line) => void process.stdout.write(`${line}\n`),
          // The same AI the worker uses (docker-compose.yml shares the settings).
          answerDependencies: (db) => ({
            db,
            llm:
              config.LLM_PROVIDER === 'openai'
                ? withCircuitBreaker(
                    createOpenAiProvider({
                      apiKey: config.LLM_API_KEY!,
                      baseUrl: config.LLM_BASE_URL,
                    }),
                  )
                : new MockLlmProvider(),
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
            // The same tools as a chat; tools that act for a customer say there's none here.
            tools: createToolbox({ plugins }),
          }),
          skillServices: () => ({
            ...(config.ENCRYPTION_KEYS
              ? { keyring: createLocalKeyring(parseKeyring(config.ENCRYPTION_KEYS)) }
              : {}),
            ...(config.IDENTITY_HASH_PEPPER ? { pepper: config.IDENTITY_HASH_PEPPER } : {}),
            ...(config.SHOPIFY_API_BASE_URL
              ? { shopify: { baseUrl: (shop: string) => `${config.SHOPIFY_API_BASE_URL}/${shop}` } }
              : {}),
          }),
        });
      }
  }
} catch (err) {
  const parseError = (err as { code?: unknown }).code;
  if (
    err instanceof UsageError ||
    err instanceof AdminUsageError ||
    err instanceof SourceError ||
    (err instanceof BotError && isManageCommand(command)) ||
    (typeof parseError === 'string' && parseError.startsWith('ERR_PARSE_ARGS'))
  ) {
    // Mistakes a person can fix: just the message.
    process.stderr.write(`${(err as Error).message}\n`);
  } else if (
    err instanceof TelegramConnectError ||
    err instanceof WhatsAppConnectError ||
    err instanceof BotError
  ) {
    logger.error({ code: err.code }, err.message);
  } else {
    logger.error({ err }, `${command} failed`);
  }
  process.exitCode = 1;
}
