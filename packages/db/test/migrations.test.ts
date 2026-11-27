import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  defaultMigrationsDir,
  loadMigrations,
  MigrationError,
  requiredSchemaVersion,
  splitStatements,
} from '../src/index.js';

async function dirWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'replyo-migrations-'));
  await Promise.all(
    Object.entries(files).map(([name, sql]) => writeFile(path.join(dir, name), sql)),
  );
  return dir;
}

describe('loadMigrations', () => {
  it('loads files in order with checksums and the transaction flag', async () => {
    const dir = await dirWith({
      '0002_index.sql': '-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY i ON t (c);',
      '0001_init.sql': 'CREATE TABLE t (c int);',
    });
    const migrations = await loadMigrations(dir);
    expect(migrations.map((m) => [m.version, m.name, m.transactional])).toEqual([
      [1, 'init', true],
      [2, 'index', false],
    ]);
    expect(migrations[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(requiredSchemaVersion(migrations)).toBe(2);
  });

  it('rejects badly named files and gaps in the numbering', async () => {
    await expect(loadMigrations(await dirWith({ '1_init.sql': '' }))).rejects.toBeInstanceOf(
      MigrationError,
    );
    await expect(
      loadMigrations(await dirWith({ '0001_a.sql': '', '0003_c.sql': '' })),
    ).rejects.toThrow(/without gaps/);
  });

  it('finds the real migrations next to the package', async () => {
    const migrations = await loadMigrations(defaultMigrationsDir());
    expect(migrations[0]?.file).toBe('0001_foundations.sql');
  });
});

describe('splitStatements', () => {
  it('splits a no-transaction file into its statements, comments left out', () => {
    const sql = [
      '-- migrate:no-transaction',
      '-- Why; with a semicolon in the comment;',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS a_idx',
      "  ON t (a) WHERE b = 'x;y';",
      '',
      'CREATE INDEX CONCURRENTLY b_idx ON t (b);  ',
      'CREATE INDEX CONCURRENTLY c_idx ON t (c)',
    ].join('\n');
    expect(splitStatements(sql)).toEqual([
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS a_idx\n  ON t (a) WHERE b = 'x;y'",
      'CREATE INDEX CONCURRENTLY b_idx ON t (b)',
      'CREATE INDEX CONCURRENTLY c_idx ON t (c)',
    ]);
  });

  it('runs the real no-transaction migrations one statement at a time', async () => {
    for (const migration of await loadMigrations(defaultMigrationsDir())) {
      if (migration.transactional) continue;
      // Each piece is exactly one statement: no semicolon left inside any of them.
      for (const statement of splitStatements(migration.sql)) {
        expect(statement, migration.file).not.toContain(';');
      }
    }
  });
});
