import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * A small migration runner (D-041): SQL files applied in order, once each.
 *
 * - An advisory lock stops two deploys from migrating at the same time.
 * - Each file runs in its own transaction: all of it applies, or none of it.
 * - A checksum per file: editing a migration after it was applied is an error, because
 *   other environments already ran the old version.
 */

export interface Migration {
  version: number;
  name: string;
  file: string;
  sql: string;
  checksum: string;
  /** False when the file starts with `-- migrate:no-transaction` (e.g. CREATE INDEX CONCURRENTLY). */
  transactional: boolean;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const NO_TRANSACTION = /^--\s*migrate:no-transaction\s*$/m;
// Arbitrary constant shared by every Replyo migration run.
const LOCK_KEY = 7_302_514_411;

/**
 * The migrations folder: dist/migrations next to a bundled service (the build copies them
 * there, D-040), or packages/db/migrations when running from source.
 */
export function defaultMigrationsDir(): string {
  const bundled = fileURLToPath(new URL('./migrations/', import.meta.url));
  return existsSync(bundled) ? bundled : fileURLToPath(new URL('../migrations/', import.meta.url));
}

export async function loadMigrations(dir: string): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) {
      throw new MigrationError(`bad migration file name "${file}" (expected 0001_name.sql)`);
    }
    const sql = await readFile(path.join(dir, file), 'utf8');
    migrations.push({
      version: Number(match[1]),
      name: match[2]!,
      file,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
      transactional: !NO_TRANSACTION.test(sql),
    });
  }
  migrations.forEach((migration, i) => {
    if (migration.version !== i + 1) {
      throw new MigrationError(
        `migrations must be numbered 0001, 0002, … without gaps; found ${migration.file}`,
      );
    }
  });
  return migrations;
}

/** The newest schema this code needs: readiness fails until the database has it. */
export function requiredSchemaVersion(migrations: readonly Migration[]): number {
  return migrations.at(-1)?.version ?? 0;
}

interface Log {
  info(obj: object, msg?: string): void;
}

export async function migrate(
  connectionString: string,
  { dir = defaultMigrationsDir(), log }: { dir?: string; log: Log },
): Promise<{ applied: number[] }> {
  const migrations = await loadMigrations(dir);
  const client = new pg.Client({ connectionString, application_name: 'replyo-migrate' });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    integer PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version',
    );
    const known = new Map(migrations.map((m) => [m.version, m]));
    for (const row of rows) {
      const migration = known.get(row.version);
      if (!migration) {
        throw new MigrationError(
          `the database has migration ${row.version}, which this code doesn't know — deploy newer code`,
        );
      }
      if (migration.checksum !== row.checksum) {
        throw new MigrationError(
          `${migration.file} changed after it was applied; add a new migration instead of editing it`,
        );
      }
    }

    const done = new Set(rows.map((row) => row.version));
    const applied: number[] = [];
    for (const migration of migrations) {
      if (done.has(migration.version)) continue;
      log.info({ migration: migration.file }, 'applying migration');
      const record = [migration.version, migration.name, migration.checksum];
      const insert = 'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)';
      if (migration.transactional) {
        await client.query('BEGIN');
        try {
          await client.query(migration.sql);
          await client.query(insert, record);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      } else {
        // Statements like CREATE INDEX CONCURRENTLY can't run inside a transaction;
        // such files must hold a single statement.
        await client.query(migration.sql);
        await client.query(insert, record);
      }
      applied.push(migration.version);
    }
    return { applied };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}

/** The highest applied migration, or 0 before the first migration. */
export async function getSchemaVersion(pool: pg.Pool): Promise<number> {
  try {
    const { rows } = await pool.query<{ version: number | null }>(
      'SELECT max(version) AS version FROM schema_migrations',
    );
    return rows[0]?.version ?? 0;
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') return 0; // table doesn't exist yet
    throw err;
  }
}
