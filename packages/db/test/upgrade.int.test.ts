/**
 * Upgrading a live database (D-051): migration 0007 turns every Phase 1 business into an account
 * with one bot. This runs it on a separate database that holds Phase 1 data, as production would.
 */
import { copyFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { uuidv7 } from '@replyo/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { quietLog, TEST_DATABASE, testUrls } from '../../../test/support.js';
import { bootstrap, credentialsFromUrl, defaultMigrationsDir, migrate } from '../src/index.js';

const DATABASE = `${TEST_DATABASE}_upgrade`;
const inDatabase = (url: string) => url.replace(/\/[^/]+$/, `/${DATABASE}`);
const migratorUrl = inDatabase(testUrls.migrator);

const store = { tenant: uuidv7(), channel: uuidv7(), contact: uuidv7(), conversation: uuidv7() };
const clinic = { tenant: uuidv7(), channel: uuidv7() };
const oddName = { tenant: uuidv7() };

async function migrationsUpTo(version: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'replyo-upgrade-'));
  const { readdir } = await import('node:fs/promises');
  for (const file of await readdir(defaultMigrationsDir())) {
    if (Number(file.slice(0, 4)) <= version) {
      await copyFile(path.join(defaultMigrationsDir(), file), path.join(dir, file));
    }
  }
  return dir;
}

async function dropDatabase() {
  const admin = new pg.Client({ connectionString: testUrls.admin });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

let migrator: pg.Client;

beforeAll(async () => {
  await dropDatabase();
  await bootstrap({
    adminUrl: testUrls.admin,
    database: DATABASE,
    roles: {
      migrator: credentialsFromUrl(testUrls.migrator),
      app: credentialsFromUrl(testUrls.app),
      ops: credentialsFromUrl(testUrls.ops),
    },
    log: quietLog,
  });
  // The database as Phase 1 left it…
  await migrate(migratorUrl, { dir: await migrationsUpTo(6), log: quietLog });
  migrator = new pg.Client({ connectionString: migratorUrl });
  await migrator.connect();
  // …with Phase 1 data in it (the migrator role may write any account's rows).
  await migrator.query(
    `INSERT INTO tenants (id, name, business_type, settings) VALUES
       ($1, 'Shah & Sons Sarees', 'd2c', '{"description": "Silk sarees", "tone": "warm", "retentionMonths": 6}'),
       ($2, 'City Clinic', 'clinic', '{}'),
       ($3, '!!!', 'coaching', '{}')`,
    [store.tenant, clinic.tenant, oddName.tenant],
  );
  await migrator.query(
    `INSERT INTO channels (id, tenant_id, type, status, display_name) VALUES
       ($1, $2, 'telegram', 'active', '@shah_bot'),
       ($3, $4, 'telegram', 'active', '@clinic_bot')`,
    [store.channel, store.tenant, clinic.channel, clinic.tenant],
  );
  await migrator.query(
    `INSERT INTO contacts (id, tenant_id, channel_id, external_id) VALUES ($1, $2, $3, '42')`,
    [store.contact, store.tenant, store.channel],
  );
  await migrator.query(
    `INSERT INTO conversations (id, tenant_id, channel_id, contact_id, external_chat_id)
     VALUES ($1, $2, $3, $4, '42')`,
    [store.conversation, store.tenant, store.channel, store.contact],
  );
  await migrator.query(
    `INSERT INTO llm_runs (tenant_id, conversation_id, purpose, provider, model, latency_ms, outcome)
     VALUES ($1, $2, 'reply', 'mock', 'gpt-5-mini', 10, 'replied')`,
    [store.tenant, store.conversation],
  );
  // …then upgraded.
  await migrate(migratorUrl, { dir: await migrationsUpTo(7), log: quietLog });
});

afterAll(async () => {
  await migrator?.end();
  await dropDatabase();
});

const one = async <T extends pg.QueryResultRow>(sql: string, params: unknown[]) =>
  (await migrator.query<T>(sql, params)).rows[0];

describe('migration 0007 on a Phase 1 database', () => {
  it("gives every business one bot with the account's own ID, carrying its type and settings over", async () => {
    const shop = await one('SELECT * FROM bots WHERE id = $1', [store.tenant]);
    expect(shop).toMatchObject({
      tenant_id: store.tenant,
      name: 'Shah & Sons Sarees',
      template: 'support',
      description: 'Silk sarees',
      tone: 'warm',
      grounded: true,
      skills: { handoff: true, tickets: true, orders: true },
      health_topics: false,
      status: 'live',
    });
    expect(shop?.handle).toMatch(/^shah-sons-sarees-[0-9a-f]{8}$/);

    const doctor = await one('SELECT * FROM bots WHERE id = $1', [clinic.tenant]);
    expect(doctor).toMatchObject({ template: 'qa', skills: {}, health_topics: true });

    // A name with no letters or digits still gets a valid handle.
    const odd = await one<{ handle: string }>('SELECT handle FROM bots WHERE id = $1', [
      oddName.tenant,
    ]);
    expect(odd?.handle).toMatch(/^bot-[0-9a-f]{8}$/);
  });

  it('moves settings off the account and drops the business type', async () => {
    const tenant = await one('SELECT * FROM tenants WHERE id = $1', [store.tenant]);
    expect(tenant?.settings).toEqual({ retentionMonths: 6 });
    expect(tenant).not.toHaveProperty('business_type');
  });

  it('points every channel, conversation and cost record at its bot', async () => {
    const channels = await migrator.query<{ bot_id: string; tenant_id: string }>(
      'SELECT bot_id, tenant_id FROM channels',
    );
    expect(channels.rows.every((c) => c.bot_id === c.tenant_id)).toBe(true);
    const conversation = await one('SELECT bot_id FROM conversations WHERE id = $1', [
      store.conversation,
    ]);
    expect(conversation?.bot_id).toBe(store.tenant);
    const run = await one('SELECT bot_id FROM llm_runs WHERE conversation_id = $1', [
      store.conversation,
    ]);
    expect(run?.bot_id).toBe(store.tenant);
  });

  it('allows one live channel of each type per bot, not per account', async () => {
    const secondBot = uuidv7();
    await migrator.query(
      `INSERT INTO bots (id, tenant_id, name, handle, template) VALUES ($1, $2, 'FAQ', 'shah-faq-upgrade', 'qa')`,
      [secondBot, store.tenant],
    );
    await expect(
      migrator.query(
        `INSERT INTO channels (tenant_id, bot_id, type, status, display_name)
         VALUES ($1, $2, 'telegram', 'active', '@shah_faq_bot')`,
        [store.tenant, secondBot],
      ),
    ).resolves.toBeDefined();
    await expect(
      migrator.query(
        `INSERT INTO channels (tenant_id, bot_id, type, status, display_name)
         VALUES ($1, $2, 'telegram', 'active', '@another_bot')`,
        [store.tenant, secondBot],
      ),
    ).rejects.toThrow(/channels_one_live_per_bot_and_type/);
  });
});
