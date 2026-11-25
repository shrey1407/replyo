/**
 * Tenant isolation, tested against a real PostgreSQL (D-026): this is where isolation lives.
 * Maps to EC-I02 – EC-I05, EC-I13, EC-N32 and threat T-03.
 */
import { uuidv7 } from '@replyo/shared';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testUrls } from '../../../test/support.js';
import {
  assertAppRoleSafe,
  createDb,
  createPool,
  InvalidTenantIdError,
  schema,
  UnsafeDatabaseRoleError,
  withTenant,
} from '../src/index.js';

const { bots, channels, telegramBots, tenants } = schema;

/** Tables with no tenant (ARCHITECTURE §9 "Global tables"). Everything else must have RLS. */
const GLOBAL_TABLES = [
  'schema_migrations',
  // The sign-in library's tables: a person exists before any account does (D-070).
  'auth_users',
  'auth_sessions',
  'auth_accounts',
  'auth_verifications',
  'auth_two_factors',
  // Operators' commands (D-109): an account may be deleted later; the record stays.
  'operator_actions',
  // Billing (D-110): the plans everyone reads, and Razorpay's deliveries (before any account).
  'plans',
  'razorpay_events',
  // WhatsApp's dated prices (D-113): the same for every account.
  'wa_rates',
];

const noop = () => undefined;
// One connection only: proves the tenant context can't leak between transactions on it.
const appPool = createPool(testUrls.app, { applicationName: 'test-app', max: 1, onError: noop });
const opsPool = createPool(testUrls.ops, { applicationName: 'test-ops', max: 2, onError: noop });
const migratorPool = createPool(testUrls.migrator, {
  applicationName: 'test-migrator',
  max: 1,
  onError: noop,
});
const adminPool = createPool(testUrls.adminInTestDb, {
  applicationName: 'test-admin',
  max: 1,
  onError: noop,
});
const db = createDb(appPool);

const tenantA = uuidv7();
const tenantB = uuidv7();
const channelA = uuidv7();
const channelB = uuidv7();
const whatsappChannelA = uuidv7();
const botA = 1_000_000_000 + Math.floor(Math.random() * 1_000_000);

/** Postgres error code from a failed query (e.g. 42501 = RLS or privilege violation). */
async function errorCode(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause;
    return cause?.code ?? (err as { code?: string }).code;
  }
  return undefined;
}

beforeAll(async () => {
  for (const [tenantId, channelId, name] of [
    [tenantA, channelA, 'Tenant A'],
    [tenantB, channelB, 'Tenant B'],
  ] as const) {
    await withTenant(db, tenantId, async (tx) => {
      await tx.insert(tenants).values({ id: tenantId, name });
      // Each account's first bot has the account's ID (as migration 0007 sets them up).
      await tx.insert(bots).values({
        id: tenantId,
        tenantId,
        name,
        handle: `rls-${tenantId.replaceAll('-', '').slice(-12)}`,
        template: 'qa',
      });
      await tx.insert(channels).values({
        id: channelId,
        tenantId,
        botId: tenantId,
        type: 'telegram',
        displayName: `@${name}_bot`,
      });
    });
  }
  await withTenant(db, tenantA, async (tx) => {
    await tx.insert(channels).values({
      id: whatsappChannelA,
      tenantId: tenantA,
      botId: tenantA,
      type: 'whatsapp',
      displayName: '+91 demo',
    });
    await tx.insert(telegramBots).values({
      tenantId: tenantA,
      channelId: channelA,
      botUserId: botA,
      username: 'tenant_a_test_bot',
    });
  });
});

afterAll(async () => {
  // Maintenance access (ops role) removes the fixtures; channels and bots cascade.
  await opsPool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [[tenantA, tenantB]]);
  await Promise.all([appPool.end(), opsPool.end(), migratorPool.end(), adminPool.end()]);
});

describe('schema guard: every tenant table is protected', () => {
  it('has RLS enabled and forced, plus an isolation policy for the app role, on every table', async () => {
    const { rows } = await migratorPool.query<{
      table: string;
      rls: boolean;
      forced: boolean;
      has_tenant_column: boolean;
      isolation_qual: string | null;
      app_unconditional: boolean;
    }>(`
      SELECT c.relname AS table,
             c.relrowsecurity AS rls,
             c.relforcerowsecurity AS forced,
             EXISTS (SELECT 1 FROM information_schema.columns col
                     WHERE col.table_schema = 'public' AND col.table_name = c.relname
                       AND col.column_name = 'tenant_id') AS has_tenant_column,
             (SELECT p.qual FROM pg_policies p
               WHERE p.schemaname = 'public' AND p.tablename = c.relname
                 AND p.policyname = 'tenant_isolation' AND 'replyo_app' = ANY (p.roles)) AS isolation_qual,
             EXISTS (SELECT 1 FROM pg_policies p
                     WHERE p.schemaname = 'public' AND p.tablename = c.relname
                       AND ('replyo_app' = ANY (p.roles) OR 'public' = ANY (p.roles))
                       AND p.qual = 'true') AS app_unconditional
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      ORDER BY c.relname`);

    const tenantTables = rows.filter((row) => !GLOBAL_TABLES.includes(row.table));
    expect(tenantTables.length).toBeGreaterThanOrEqual(4);
    for (const row of tenantTables) {
      expect(row, `${row.table}: RLS must be enabled and forced`).toMatchObject({
        rls: true,
        forced: true,
      });
      expect(row.isolation_qual, `${row.table}: needs a tenant_isolation policy`).toContain(
        'current_tenant_id()',
      );
      expect(row.app_unconditional, `${row.table}: the app role must never see all rows`).toBe(
        false,
      );
    }
    // A table with tenant_id can't hide in the global list.
    for (const row of rows.filter((r) => GLOBAL_TABLES.includes(r.table))) {
      expect(row.has_tenant_column, `${row.table} is global but has tenant_id`).toBe(false);
    }
  });

  it('matches the typed Drizzle schema column for column (SQL is the source of truth)', async () => {
    for (const table of Object.values(schema.tenantTables)) {
      const config = getTableConfig(table);
      const { rows } = await migratorPool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1`,
        [config.name],
      );
      expect(
        config.columns.map((column) => column.name).sort(),
        `columns of ${config.name}`,
      ).toEqual(rows.map((row) => row.column_name).sort());
    }
  });
});

describe('tenant isolation (RLS)', () => {
  it('returns zero rows when no tenant is set — fails closed (EC-I03)', async () => {
    const { rows } = await appPool.query<{ n: number }>('SELECT count(*)::int AS n FROM channels');
    expect(rows[0]?.n).toBe(0);
    const tenantRows = await appPool.query<{ n: number }>('SELECT count(*)::int AS n FROM tenants');
    expect(tenantRows.rows[0]?.n).toBe(0);
  });

  it('shows a tenant only its own rows, even when the code forgets a filter (EC-I02)', async () => {
    const visible = await withTenant(db, tenantA, (tx) => tx.select().from(channels));
    expect(visible.map((c) => c.tenantId)).toEqual([tenantA, tenantA]);
    const ids = visible.map((c) => c.id);
    expect(ids).toContain(channelA);
    expect(ids).not.toContain(channelB);
  });

  it('refuses to insert a row for another tenant', async () => {
    const code = await errorCode(
      withTenant(db, tenantA, (tx) =>
        tx
          .insert(channels)
          .values({ tenantId: tenantB, botId: tenantB, type: 'telegram', displayName: 'x' }),
      ),
    );
    expect(code).toBe('42501'); // new row violates row-level security policy
  });

  it("can't update another tenant's rows, or move its own rows to another tenant", async () => {
    const updated = await withTenant(db, tenantA, (tx) =>
      tx
        .update(channels)
        .set({ displayName: 'hijacked' })
        .where(eq(channels.id, channelB))
        .returning(),
    );
    expect(updated).toHaveLength(0);

    const moveCode = await errorCode(
      withTenant(db, tenantA, (tx) =>
        tx.update(channels).set({ tenantId: tenantB }).where(eq(channels.id, channelA)),
      ),
    );
    expect(moveCode).toBe('42501');

    const { rows } = await opsPool.query<{ display_name: string }>(
      'SELECT display_name FROM channels WHERE id = $1',
      [channelB],
    );
    expect(rows[0]?.display_name).toBe('@Tenant B_bot');
  });

  it("blocks references to another tenant's rows with composite foreign keys (EC-I05)", async () => {
    const code = await errorCode(
      withTenant(db, tenantA, (tx) =>
        tx.insert(telegramBots).values({
          tenantId: tenantA,
          channelId: channelB, // B's channel
          botUserId: botA + 1,
          username: 'sneaky_bot',
        }),
      ),
    );
    expect(code).toBe('23503'); // foreign key violation
  });

  it('only lets a Telegram bot row point at a Telegram channel', async () => {
    const code = await errorCode(
      withTenant(db, tenantA, (tx) =>
        tx.insert(telegramBots).values({
          tenantId: tenantA,
          channelId: whatsappChannelA,
          botUserId: botA + 2,
          username: 'wrong_type_bot',
        }),
      ),
    );
    expect(code).toBe('23503');
  });

  it('lets one Telegram bot belong to only one business (EC-N32)', async () => {
    const code = await errorCode(
      withTenant(db, tenantB, (tx) =>
        tx.insert(telegramBots).values({
          tenantId: tenantB,
          channelId: channelB,
          botUserId: botA, // already connected by tenant A
          username: 'tenant_a_test_bot',
        }),
      ),
    );
    expect(code).toBe('23505'); // unique violation
  });

  it('never carries the tenant into the next transaction on a pooled connection (EC-I04)', async () => {
    await withTenant(db, tenantA, (tx) => tx.select().from(channels));
    const { rows } = await appPool.query<{ tenant: string | null; n: number }>(`
      SELECT current_setting('app.tenant_id', true) AS tenant,
             (SELECT count(*)::int FROM channels) AS n`);
    expect(rows[0]?.tenant ?? '').toBe('');
    expect(rows[0]?.n).toBe(0);
  });

  it('rejects a malformed tenant ID before touching the database', async () => {
    await expect(withTenant(db, "' OR 1=1 --", () => Promise.resolve())).rejects.toBeInstanceOf(
      InvalidTenantIdError,
    );
  });
});

describe('roles and privileges (D-039)', () => {
  it("doesn't let the app role delete a business", async () => {
    const code = await errorCode(
      withTenant(db, tenantA, (tx) => tx.delete(tenants).where(eq(tenants.id, tenantA))),
    );
    expect(code).toBe('42501'); // permission denied
  });

  it('gives maintenance jobs (ops role) access to every tenant through an explicit policy', async () => {
    const { rows } = await opsPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM tenants WHERE id = ANY($1::uuid[])',
      [[tenantA, tenantB]],
    );
    expect(rows[0]?.n).toBe(2);
  });

  it('accepts the app role and refuses roles that would bypass RLS', async () => {
    await expect(assertAppRoleSafe(appPool)).resolves.toBeUndefined();
    await expect(assertAppRoleSafe(opsPool)).rejects.toBeInstanceOf(UnsafeDatabaseRoleError);
    await expect(assertAppRoleSafe(migratorPool)).rejects.toThrow(/owns the tables/);
    await expect(assertAppRoleSafe(adminPool)).rejects.toThrow(/superuser/);
  });
});

describe('database helpers', () => {
  it('generates UUIDv7 IDs in SQL (PostgreSQL 17 has no built-in uuidv7)', async () => {
    const { rows } = await appPool.query<{ id: string }>('SELECT uuid_v7()::text AS id');
    const id = rows[0]!.id;
    expect(id[14]).toBe('7');
    const ms = parseInt(id.replace(/-/g, '').slice(0, 12), 16);
    expect(Math.abs(ms - Date.now())).toBeLessThan(60_000);
  });

  it('keeps updated_at current on every update', async () => {
    const [before] = await withTenant(db, tenantA, (tx) =>
      tx.select({ updatedAt: tenants.updatedAt }).from(tenants),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [after] = await withTenant(db, tenantA, (tx) =>
      tx
        .update(tenants)
        .set({ timezone: 'Asia/Kolkata' })
        .returning({ updatedAt: tenants.updatedAt }),
    );
    expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
  });

  it('runs raw SQL inside withTenant with the tenant set', async () => {
    const result = await withTenant(db, tenantB, (tx) =>
      tx.execute<{ tenant: string }>(sql`select current_tenant_id()::text as tenant`),
    );
    expect(result.rows[0]?.tenant).toBe(tenantB);
  });
});
