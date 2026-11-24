import { copyFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { quietLog, testUrls } from '../../../test/support.js';
import {
  createDb,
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
