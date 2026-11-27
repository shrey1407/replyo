import { schema, withTenant, type Db } from '@replyo/db';
import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  BillingError,
  cancelOpenSubscriptions,
  hasOpenSubscriptionIn,
  stopBillingBeforeClosing,
} from '../billing/billing.js';
import type { RazorpayClient } from '../billing/razorpay.js';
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
 *
 * Nothing is charged for an account on its way out: setting it to close cancels its plan at
 * Razorpay (at the end of the month paid for), and deleting it cancels whatever is left, now.
 * The database refuses a closing date sooner than 30 days off (migration 0025).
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

/** When the account goes for good, if it is set to (null: it isn't, or there's no such account). */
async function closingDate(db: Db, tenantId: string): Promise<Date | null> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx.select({ closesAt: tenants.closesAt }).from(tenants),
  );
  return row?.closesAt ?? null;
}

/**
 * Sets the account to be deleted CLOSE_AFTER_DAYS from now. Its bots stop answering at once.
 * Its plan is cancelled at Razorpay first, at the end of the month already paid for (an unpaid
 * checkout or a halted plan, now); if Razorpay can't do that, the account is not set to close
 * (BillingError). Keeping the account later doesn't restart the plan: the owner chooses one
 * again. Asking again changes nothing: the first date stands.
 */
export async function scheduleClosing(
  deps: { db: Db; razorpay: RazorpayClient | null },
  tenantId: string,
  input: { userId: string },
): Promise<Date> {
  const already = await closingDate(deps.db, tenantId);
  if (already) return already;
  await stopBillingBeforeClosing(deps, tenantId);
  return withTenant(deps.db, tenantId, async (tx) => {
    const [row] = await tx.select({ closesAt: tenants.closesAt }).from(tenants).for('update');
    if (!row) throw new AccountError('not_found', 'No such account.');
    if (row.closesAt) return row.closesAt;
    const closesAt = new Date(Date.now() + CLOSE_AFTER_DAYS * 86_400_000);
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
  /**
   * To cancel at Razorpay whatever of the account's billing hasn't ended. Without it, an
   * account with such a subscription isn't deleted: it waits for a run that has it.
   */
  razorpay?: RazorpayClient | null;
}

const isDue = (closesAt: Date | null | undefined): closesAt is Date =>
  closesAt !== null && closesAt !== undefined && closesAt.getTime() <= Date.now();

/**
 * Deletes an account for good, once its 30 days are up (null otherwise, and nothing changes).
 * Whatever of its billing hasn't ended is cancelled at Razorpay first, now: if that fails,
 * nothing is deleted and it throws (the nightly job tries again the next night). Its channels
 * are disconnected and their secrets wiped; then the account's row goes, and every row of every
 * table that belongs to it goes with it (each one's foreign key cascades from `tenants`),
 * through a database function that refuses any account not yet due. After the commit, Telegram
 * is told to stop sending, and sessions that worked in the account point nowhere. Returns who
 * to tell.
 */
export async function closeAccountNow(
  deps: CloseDependencies,
  tenantId: string,
): Promise<{ name: string; owners: Owner[] } | null> {
  if (!isDue(await closingDate(deps.db, tenantId))) return null;
  await cancelOpenSubscriptions(deps, tenantId);
  const closed = await withTenant(deps.db, tenantId, async (tx) => {
    const [account] = await tx
      .select({ name: tenants.name, closesAt: tenants.closesAt })
      .from(tenants)
      .for('update');
    if (!account || !isDue(account.closesAt)) return null;
    // A checkout opened since: it is cancelled first, on the next run.
    if (await hasOpenSubscriptionIn(tx)) {
      throw new BillingError('razorpay_failed', 'A subscription was opened meanwhile.');
    }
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
