import { schema, withTenant, type Db } from '@replyo/db';
import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  disconnectChannelsIn,
  finishCleanup,
  type CleanupDependencies,
} from '../dashboard/channels.js';
import { AccountError } from './members.js';

const { authUsers, channels, memberships, tenants } = schema;

/**
 * An account's life after sign-up (Phase 6, D-108, D-109):
 *
 *   active ──owner deletes──▶ closing (30 days) ──nightly job──▶ gone, with everything in it
 *     ▲                          │
 *     └────────owner keeps───────┘
 *
 * Separately, Replyo's operators can suspend an account (the admin commands). While an account
 * is suspended or closing its bots answer no one — the AI turn, the web chat and the public
 * lookups all check — but the team can still sign in, read, export, and (if closing) keep it.
 */

/** How long an owner has to change their mind. */
export const CLOSE_AFTER_DAYS = 30;

export interface AccountState {
  status: 'active' | 'suspended';
  suspendedReason: string | null;
  closesAt: Date | null;
}

/** An account's bots answer only while it is active and not waiting to be deleted. */
export const accountAnswers = (state: { status: string; closesAt: Date | null }): boolean =>
  state.status === 'active' && state.closesAt === null;

export async function accountState(db: Db, tenantId: string): Promise<AccountState> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        status: tenants.status,
        suspendedReason: tenants.suspendedReason,
        closesAt: tenants.closesAt,
      })
      .from(tenants),
  );
  if (!row) throw new AccountError('not_found', 'No such account.');
  return row;
}

/**
 * Sets the account to be deleted CLOSE_AFTER_DAYS from now. Its bots stop answering at once.
 * Asking again changes nothing: the first date stands.
 */
export async function scheduleClosing(
  db: Db,
  tenantId: string,
  input: { userId: string; now?: Date },
): Promise<Date> {
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx.select({ closesAt: tenants.closesAt }).from(tenants).for('update');
    if (!row) throw new AccountError('not_found', 'No such account.');
    if (row.closesAt) return row.closesAt;
    const closesAt = new Date((input.now ?? new Date()).getTime() + CLOSE_AFTER_DAYS * 86_400_000);
    await tx
      .update(tenants)
      .set({ closesAt, closeRequestedBy: input.userId })
      .where(eq(tenants.id, tenantId));
    return closesAt;
  });
}

/** Calls the deletion off; the bots answer again (unless the account is suspended). */
export async function keepAccount(db: Db, tenantId: string): Promise<boolean> {
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx.select({ closesAt: tenants.closesAt }).from(tenants).for('update');
    if (!row?.closesAt) return false;
    await tx
      .update(tenants)
      .set({ closesAt: null, closeRequestedBy: null })
      .where(eq(tenants.id, tenantId));
    return true;
  });
}

export interface Owner {
  name: string;
  email: string;
}

/** The account's owners, to tell them about its deletion or an export. */
export async function ownersOf(db: Db, tenantId: string): Promise<Owner[]> {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select({ name: authUsers.name, email: authUsers.email })
      .from(memberships)
      .innerJoin(authUsers, eq(authUsers.id, memberships.userId))
      .where(eq(memberships.role, 'owner')),
  );
}

export interface CloseDependencies extends CleanupDependencies {
  db: Db;
  pool: pg.Pool;
}

/**
 * Deletes an account for good, once its 30 days are up (null otherwise, and nothing changes).
 * Its channels are disconnected and their secrets wiped; then the account's row goes, and every
 * row of every table that belongs to it goes with it (each one's foreign key cascades from
 * `tenants`), through a database function that refuses any account not yet due. After the
 * commit, Telegram is told to stop sending, and sessions that worked in the account point
 * nowhere. Returns who to tell.
 */
export async function closeAccountNow(
  deps: CloseDependencies,
  tenantId: string,
): Promise<{ name: string; owners: Owner[] } | null> {
  const closed = await withTenant(deps.db, tenantId, async (tx) => {
    const [account] = await tx
      .select({ name: tenants.name, closesAt: tenants.closesAt })
      .from(tenants)
      .for('update');
    if (!account?.closesAt || account.closesAt.getTime() > Date.now()) return null;
    const owners = await tx
      .select({ name: authUsers.name, email: authUsers.email })
      .from(memberships)
      .innerJoin(authUsers, eq(authUsers.id, memberships.userId))
      .where(eq(memberships.role, 'owner'));
    const live = await tx.select({ id: channels.id }).from(channels);
    const pending = await disconnectChannelsIn(
      tx,
      live.map((c) => c.id),
    );
    const gone = await tx.execute<{ gone: boolean }>(
      sql`SELECT delete_closed_account(${tenantId}) AS gone`,
    );
    // Kept at this very moment: undo the disconnects with everything else.
    if (!gone.rows[0]?.gone) throw new AccountError('not_found', 'The account is not due.');
    return { name: account.name, owners, pending };
  });
  if (!closed) return null;
  await finishCleanup(deps, closed.pending);
  await deps.pool.query(
    'UPDATE auth_sessions SET active_tenant_id = NULL WHERE active_tenant_id = $1',
    [tenantId],
  );
  return { name: closed.name, owners: closed.owners };
}

/** The nightly job: every account whose 30 days are up. */
export async function closeDueAccounts(
  deps: CloseDependencies,
  now: Date = new Date(),
): Promise<{ tenantId: string; name: string; owners: Owner[] }[]> {
  const { rows } = await deps.pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM accounts_due_to_close($1)',
    [now],
  );
  const closed = [];
  for (const { tenant_id } of rows) {
    try {
      const result = await closeAccountNow(deps, tenant_id);
      if (result) closed.push({ tenantId: tenant_id, ...result });
    } catch (err) {
      // Nothing of it was deleted (the transaction rolled back): tried again tomorrow night.
      deps.logger.warn({ err, tenant_id }, 'account not closed; trying again tomorrow');
    }
  }
  return closed;
}
