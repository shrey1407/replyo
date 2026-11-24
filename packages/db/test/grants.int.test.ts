/**
 * Who may run the database's functions (D-009, D-039, migration 0017). PostgreSQL lets every
 * role run a new function unless PUBLIC loses that right by name, so this checks the catalog
 * itself: the lookups across accounts run for the app role only, never for ops or PUBLIC.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { testUrls } from '../../../test/support.js';
import { createPool, DB_ROLES } from '../src/index.js';

const noop = () => undefined;
const adminPool = createPool(testUrls.adminInTestDb, {
  applicationName: 'test-grants',
  max: 1,
  onError: noop,
});
const opsPool = createPool(testUrls.ops, {
  applicationName: 'test-grants-ops',
  max: 1,
  onError: noop,
});
const migratorPool = createPool(testUrls.migrator, {
  applicationName: 'test-grants-migrator',
  max: 1,
  onError: noop,
});

afterAll(async () => {
  await Promise.all([adminPool.end(), opsPool.end(), migratorPool.end()]);
});

interface FunctionAccess {
  name: string;
  definer: boolean;
  public: boolean;
  app: boolean;
  ops: boolean;
}

/** Every function the migrator made (not an extension's), and who may run it. */
async function functions(): Promise<FunctionAccess[]> {
  const { rows } = await adminPool.query<FunctionAccess>(
    `SELECT p.oid::regprocedure::text AS name,
            p.prosecdef AS definer,
            (p.proacl IS NULL OR EXISTS (
               SELECT 1 FROM aclexplode(p.proacl) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public,
            has_function_privilege($2, p.oid, 'EXECUTE') AS app,
            has_function_privilege($3, p.oid, 'EXECUTE') AS ops
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proowner = $1::regrole
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1`,
    [DB_ROLES.migrator, DB_ROLES.app, DB_ROLES.ops],
  );
  return rows;
}

describe('who may run the functions', () => {
  it('no function the migrator made can be run by every role (PUBLIC)', async () => {
    const all = await functions();
    expect(all.length).toBeGreaterThan(10);
    expect(all.filter((f) => f.public).map((f) => f.name)).toEqual([]);
  });

  it('the lookups across accounts run for the app role, never for ops', async () => {
    const lookups = (await functions()).filter((f) => f.definer);
    expect(lookups.map((f) => f.name)).toContain('resolve_bot_handle(text)');
    expect(lookups.filter((f) => !f.app).map((f) => f.name)).toEqual([]);
    expect(lookups.filter((f) => f.ops).map((f) => f.name)).toEqual([]);
  });

  it('refuses ops when it tries one', async () => {
    await expect(
      opsPool.query(`SELECT * FROM resolve_bot_handle('demo-store')`),
    ).rejects.toMatchObject(
      { code: '42501' }, // insufficient_privilege
    );
  });

  it('starts a function made later without PUBLIC too', async () => {
    const client = await migratorPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `CREATE FUNCTION grants_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      );
      const { rows } = await client.query<{ public: boolean }>(
        `SELECT (proacl IS NULL OR EXISTS (
                   SELECT 1 FROM aclexplode(proacl) a
                    WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public
           FROM pg_proc WHERE proname = 'grants_probe'`,
      );
      expect(rows[0]?.public).toBe(false);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
