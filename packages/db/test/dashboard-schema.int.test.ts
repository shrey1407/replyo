/**
 * The dashboard's tables (Phase 4): the typed schema matches the SQL, and the two lookups
 * across accounts return only what they should, to the app role only.
 */
import { randomBytes } from 'node:crypto';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { afterAll, describe, expect, it } from 'vitest';
import { testUrls } from '../../../test/support.js';
import { createDb, createPool, schema, withTenant } from '../src/index.js';
import { uuidv7 } from '@replyo/shared';

const noop = () => undefined;
const appPool = createPool(testUrls.app, {
  applicationName: 'test-dash-schema',
  max: 2,
  onError: noop,
});
const opsPool = createPool(testUrls.ops, {
  applicationName: 'test-dash-ops',
  max: 1,
  onError: noop,
});
const migratorPool = createPool(testUrls.migrator, {
  applicationName: 'test-dash-migrator',
  max: 1,
  onError: noop,
});
const db = createDb(appPool);

afterAll(() => Promise.all([appPool.end(), opsPool.end(), migratorPool.end()]));

describe('dashboard schema', () => {
  it('matches the typed Drizzle schema column for column', async () => {
    for (const table of [
      ...Object.values(schema.authTables),
      ...Object.values(schema.dashboardTables),
      schema.bots,
    ]) {
      const config = getTableConfig(table);
      const { rows } = await migratorPool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1`,
        [config.name],
      );
      expect(config.columns.map((c) => c.name).sort(), config.name).toEqual(
        rows.map((r) => r.column_name).sort(),
      );
    }
  });

  it("lists a user's own accounts only, through user_accounts()", async () => {
    const [a, b, c] = [uuidv7(), uuidv7(), uuidv7()];
    const user = uuidv7();
    const stranger = uuidv7();
    await appPool.query(
      "INSERT INTO auth_users (id, name, email) VALUES ($1, 'U', $2), ($3, 'S', $4)",
      [
        user,
        `u-${randomBytes(4).toString('hex')}@example.com`,
        stranger,
        `s-${randomBytes(4).toString('hex')}@example.com`,
      ],
    );
    for (const [tenant, name] of [
      [a, 'Alpha'],
      [b, 'Beta'],
      [c, 'Gamma'],
    ] as const) {
      await withTenant(db, tenant, (tx) => tx.insert(schema.tenants).values({ id: tenant, name }));
    }
    await withTenant(db, a, (tx) =>
      tx.insert(schema.memberships).values({ tenantId: a, userId: user, role: 'owner' }),
    );
    await withTenant(db, b, (tx) =>
      tx.insert(schema.memberships).values({ tenantId: b, userId: user, role: 'agent' }),
    );
    await withTenant(db, c, (tx) =>
      tx.insert(schema.memberships).values({ tenantId: c, userId: stranger, role: 'owner' }),
    );
    const { rows } = await appPool.query<{ name: string; role: string }>(
      'SELECT name, role FROM user_accounts($1)',
      [user],
    );
    expect(rows).toEqual([
      { name: 'Alpha', role: 'owner' },
      { name: 'Beta', role: 'agent' },
    ]);
    // Without the function, the app role sees no memberships at all (no tenant set).
    const direct = await appPool.query('SELECT * FROM memberships');
    expect(direct.rows).toHaveLength(0);
  });

  it('keeps the cross-account lookups away from the maintenance role', async () => {
    await expect(opsPool.query('SELECT * FROM user_accounts($1)', [uuidv7()])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      opsPool.query('SELECT * FROM resolve_invitation($1)', [Buffer.alloc(32)]),
    ).rejects.toThrow(/permission denied/);
  });
});
