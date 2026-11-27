import { copyFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { quietLog, TEST_DATABASE, testUrls } from '../../../test/support.js';
import {
  bootstrap,
  createDb,
  credentialsFromUrl,
  createPool,
  databaseReadinessCheck,
  defaultMigrationsDir,
  DEMO_TENANTS,
  getSchemaVersion,
  loadMigrations,
  migrate,
  MigrationError,
  requiredSchemaVersion,
  schema,
  seedDemoData,
  withTenant,
} from '../src/index.js';

const appPool = createPool(testUrls.app, {
  applicationName: 'test-migrations',
  max: 2,
  onError: () => undefined,
});

afterAll(() => appPool.end());

describe('migrate', () => {
  it('is a no-op the second time (global setup already ran it)', async () => {
    await expect(migrate(testUrls.migrator, { log: quietLog })).resolves.toEqual({ applied: [] });
  });

  it('refuses to run if an applied migration was edited', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'replyo-edited-'));
    await copyFile(
      path.join(defaultMigrationsDir(), '0001_foundations.sql'),
      path.join(dir, '0001_foundations.sql'),
    );
    await writeFile(path.join(dir, '0001_foundations.sql'), '\n-- sneaky edit', { flag: 'a' });
    await expect(migrate(testUrls.migrator, { dir, log: quietLog })).rejects.toThrow(
      /changed after it was applied/,
    );
  });

  it('refuses to run old code against a newer database', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'replyo-empty-'));
    await expect(migrate(testUrls.migrator, { dir: empty, log: quietLog })).rejects.toBeInstanceOf(
      MigrationError,
    );
  });
});

describe('migrate, on a database of its own', () => {
  // The runner's edge cases change the schema, so they run on a scratch database.
  const DATABASE = `${TEST_DATABASE}_runner`;
  const url = testUrls.migrator.replace(/\/[^/]+$/, `/${DATABASE}`);
  const files: Record<string, string> = {};
  /** The migrations so far plus these new ones, in a folder of their own. */
  const withFiles = async (added: Record<string, string>) => {
    Object.assign(files, added);
    const dir = await mkdtemp(path.join(tmpdir(), 'replyo-runner-'));
    for (const [name, sql] of Object.entries(files)) await writeFile(path.join(dir, name), sql);
    return dir;
  };
  const dropDatabase = async () => {
    const admin = new pg.Client({ connectionString: testUrls.admin });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  };
  const withClient = async <T>(work: (client: pg.Client) => Promise<T>) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };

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
  });
  afterAll(dropDatabase);

  it('builds several indexes concurrently from one no-transaction file', async () => {
    const dir = await withFiles({
      '0001_table.sql': 'CREATE TABLE t (a int, b int);',
      '0002_indexes.sql': [
        '-- migrate:no-transaction',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS t_a_idx ON t (a);',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS t_b_idx ON t (b);',
      ].join('\n'),
    });
    await expect(migrate(url, { dir, log: quietLog })).resolves.toEqual({ applied: [1, 2] });
    const { rows } = await withClient((client) =>
      client.query<{ name: string; valid: boolean }>(
        `SELECT indexrelid::regclass::text AS name, indisvalid AS valid FROM pg_index
          WHERE indrelid = 't'::regclass ORDER BY 1`,
      ),
    );
    expect(rows).toEqual([
      { name: 't_a_idx', valid: true },
      { name: 't_b_idx', valid: true },
    ]);
  });

  it("isn't done while a failed build left an index half-made, and says how to fix it", async () => {
    const dir = await withFiles({
      '0003_twice.sql': 'CREATE TABLE d (n int); INSERT INTO d VALUES (1), (1);',
      '0004_unique.sql':
        '-- migrate:no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS d_n_key ON d (n);',
    });
    // The build fails on the duplicate, leaving an invalid index that IF NOT EXISTS then skips.
    await expect(migrate(url, { dir, log: quietLog })).rejects.toMatchObject({ code: '23505' });
    await expect(migrate(url, { dir, log: quietLog })).rejects.toThrow(
      /0004_unique\.sql: an earlier run left d_n_key half-built; drop it/,
    );
    await withClient(async (client) => {
      await client.query('DROP INDEX CONCURRENTLY d_n_key');
      await client.query('DELETE FROM d WHERE ctid = (SELECT max(ctid) FROM d)');
    });
    await expect(migrate(url, { dir, log: quietLog })).resolves.toEqual({ applied: [4] });
  });

  it('gives up waiting for a lock instead of holding up every query behind it', async () => {
    const dir = await withFiles({ '0005_column.sql': 'ALTER TABLE t ADD COLUMN c int;' });
    await withClient(async (reader) => {
      // A long read holds the table: the ALTER would wait, and everyone else behind it.
      await reader.query('BEGIN');
      await reader.query('LOCK TABLE t IN ACCESS SHARE MODE');
      const started = Date.now();
      await expect(
        migrate(url, { dir, log: quietLog, lockTimeout: '200ms' }),
      ).rejects.toMatchObject({ code: '55P03' }); // lock_not_available
      expect(Date.now() - started).toBeLessThan(5_000);
      await reader.query('ROLLBACK');
    });
    await expect(migrate(url, { dir, log: quietLog })).resolves.toEqual({ applied: [5] });
  });
});

describe('schema version and readiness', () => {
  it('reports the applied version to the app role', async () => {
    const latest = requiredSchemaVersion(await loadMigrations(defaultMigrationsDir()));
    await expect(getSchemaVersion(appPool)).resolves.toBe(latest);
  });

  it('is ready when the schema is at least what the code needs', async () => {
    const latest = requiredSchemaVersion(await loadMigrations(defaultMigrationsDir()));
    await expect(databaseReadinessCheck(appPool, latest).check()).resolves.toBeUndefined();
    await expect(databaseReadinessCheck(appPool, latest + 1).check()).rejects.toThrow(
      new RegExp(`needs ${latest + 1}`),
    );
  });
});

describe('seedDemoData', () => {
  it('creates the demo businesses through RLS and can run twice', async () => {
    const db = createDb(appPool);
    await seedDemoData(db);
    await seedDemoData(db);
    for (const demo of DEMO_TENANTS) {
      const rows = await withTenant(db, demo.id, (tx) => tx.select().from(schema.tenants));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: demo.id, name: demo.name });
    }
  });
});
