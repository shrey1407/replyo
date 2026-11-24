import { loadMigrateConfig, loadOrExit } from '@replyo/config';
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
} from '@replyo/db';
import { createLogger } from '@replyo/observability';

/**
 * Database CLI (D-041):
 *   bootstrap  roles, database, extensions — needs DATABASE_ADMIN_URL (run rarely)
 *   migrate    applies pending migrations as replyo_migrator (every deploy)
 *   seed       demo businesses — local and test environments only
 *   status     applied vs required schema version
 *   all        bootstrap (if an admin URL is set) → migrate → seed (local/test only)
 */

const COMMANDS = ['bootstrap', 'migrate', 'seed', 'status', 'all'] as const;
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

async function runSeed(): Promise<void> {
  if (!seedAllowed) throw new Error('seed runs only when APP_ENV is local or test');
  if (!config.DATABASE_URL) throw new Error('seed needs DATABASE_URL (the app role)');
  const pool = createPool(config.DATABASE_URL, {
    applicationName: 'replyo-seed',
    max: 1,
    onError: (err) => logger.error({ err }, 'database pool error'),
  });
  try {
    await seedDemoData(createDb(pool));
    logger.info({ tenants: DEMO_TENANTS.map((t) => `${t.name} (${t.id})`) }, 'demo data ready');
  } finally {
    await pool.end();
  }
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
    case 'all':
      if (config.DATABASE_ADMIN_URL) await runBootstrap();
      else logger.info('DATABASE_ADMIN_URL not set, skipping bootstrap');
      await runMigrate();
      if (seedAllowed) await runSeed();
      break;
  }
} catch (err) {
  logger.error({ err }, `${command} failed`);
  process.exitCode = 1;
}
