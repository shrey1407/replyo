import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { sql } from 'drizzle-orm';
import type pg from 'pg';

const { tenants } = schema;

/**
 * The nightly retention purge (SECURITY.md §7.4, T-23, D-076): whatever is past the account's
 * retention period goes, one account at a time, inside that account's Row-Level Security scope.
 * The list of accounts is the only look across them, through a narrow database function.
 *
 * | What                         | Kept for                                             |
 * | conversations, their messages | the account's choice: 3, 6, 12 (default) or 24 months; |
 * |                              | at most 6 months for bots with health topics on        |
 * | contacts with no chat left    | the same                                             |
 * | raw webhook events            | 14 days                                              |
 * | used or expired buttons       | 1 day after use or expiry                            |
 * | AI cost records (no text)     | 12 months                                            |
 * | knowledge-gap questions       | the account's retention                              |
 * | deleted bots' channels        | until their last conversation is gone (the bot's row  |
 * |                              | stays, so its handle is never reused)                 |
 *
 * Erasure requests and the opt-out list stay while the account exists (keyed hashes only);
 * the audit log is append-only and kept.
 */

export const RAW_EVENT_DAYS = 14;
export const COST_RECORD_MONTHS = 12;
export const HEALTH_TOPICS_MAX_MONTHS = 6;
/** Deletes go in batches, so one big account never holds a long transaction. */
const BATCH = 500;

export interface PurgeCounts {
  conversations: number;
  contacts: number;
  events: number;
  buttons: number;
  costRecords: number;
  gaps: number;
  bots: number;
}

const empty = (): PurgeCounts => ({
  conversations: 0,
  contacts: 0,
  events: 0,
  buttons: 0,
  costRecords: 0,
  gaps: 0,
  bots: 0,
});

async function deleted(tx: TenantTx, statement: ReturnType<typeof sql>): Promise<number> {
  const result = await tx.execute(statement);
  return result.rowCount ?? 0;
}

/** Purges one account; repeats each batched delete until nothing is left to delete. */
export async function purgeAccount(
  db: Db,
  tenantId: string,
  now: Date = new Date(),
): Promise<PurgeCounts> {
  const counts = empty();
  const [account] = await withTenant(db, tenantId, (tx) =>
    tx.select({ settings: tenants.settings }).from(tenants),
  );
  if (!account) return counts;
  const chosen = Number((account.settings as { retentionMonths?: unknown }).retentionMonths);
  const months = Number.isInteger(chosen) && chosen > 0 ? chosen : 12;
  const healthMonths = Math.min(months, HEALTH_TOPICS_MAX_MONTHS);
  const at = now.toISOString();

  const repeat = async (statement: () => ReturnType<typeof sql>) => {
    let total = 0;
    for (;;) {
      const n = await withTenant(db, tenantId, (tx) => deleted(tx, statement()));
      total += n;
      if (n < BATCH) return total;
    }
  };

  // Conversations past retention (messages, buttons and the rest go with them, by cascade).
  counts.conversations = await repeat(
    () => sql`
      DELETE FROM conversations WHERE id IN (
        SELECT c.id FROM conversations c JOIN bots b ON b.id = c.bot_id
         WHERE coalesce(c.last_message_at, c.created_at) <
               ${at}::timestamptz - make_interval(months =>
                 CASE WHEN b.health_topics THEN ${healthMonths}::int ELSE ${months}::int END)
         LIMIT ${BATCH})`,
  );
  // People with no conversation left, quiet for as long — by the same rule as their bot's chats.
  counts.contacts = await repeat(
    () => sql`
      DELETE FROM contacts WHERE id IN (
        SELECT ct.id FROM contacts ct
          JOIN channels ch ON ch.id = ct.channel_id
          JOIN bots b ON b.id = ch.bot_id
         WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.contact_id = ct.id)
           AND ct.updated_at < ${at}::timestamptz - make_interval(months =>
                 CASE WHEN b.health_topics THEN ${healthMonths}::int ELSE ${months}::int END)
         LIMIT ${BATCH})`,
  );
  counts.events = await repeat(
    () => sql`
      DELETE FROM webhook_events WHERE id IN (
        SELECT id FROM webhook_events
         WHERE received_at < ${at}::timestamptz - make_interval(days => ${RAW_EVENT_DAYS}::int)
         LIMIT ${BATCH})`,
  );
  counts.buttons = await repeat(
    () => sql`
      DELETE FROM pending_actions WHERE id IN (
        SELECT id FROM pending_actions
         WHERE coalesce(used_at, expires_at) < ${at}::timestamptz - interval '1 day'
         LIMIT ${BATCH})`,
  );
  counts.costRecords = await repeat(
    () => sql`
      DELETE FROM llm_runs WHERE id IN (
        SELECT id FROM llm_runs
         WHERE created_at < ${at}::timestamptz - make_interval(months => ${COST_RECORD_MONTHS}::int)
         LIMIT ${BATCH})`,
  );
  counts.gaps = await repeat(
    () => sql`
      DELETE FROM knowledge_gaps WHERE id IN (
        SELECT id FROM knowledge_gaps
         WHERE last_asked_at < ${at}::timestamptz - make_interval(months => ${months}::int)
         LIMIT ${BATCH})`,
  );
  // A deleted bot's channels go once its last conversation has (D-074). The bot's row stays,
  // hidden and emptied, so its handle — in links people were sent — is never reused.
  counts.bots = await withTenant(db, tenantId, async (tx) => {
    const done = await tx.execute<{ id: string }>(sql`
      SELECT b.id FROM bots b
       WHERE b.deleted_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM channels ch WHERE ch.bot_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.bot_id = b.id)`);
    for (const { id } of done.rows) {
      await tx.execute(sql`DELETE FROM channels WHERE bot_id = ${id}`);
    }
    return done.rows.length;
  });
  return counts;
}

/**
 * The whole nightly run: every account, then the sign-in library's expired rows. An account
 * that fails is logged and left for the next night; the others are purged all the same.
 */
export async function purgeRetention(
  deps: { db: Db; pool: pg.Pool; logger: { warn(obj: object, msg?: string): void } },
  now: Date = new Date(),
): Promise<{ accounts: number; failed: number; totals: PurgeCounts; sessions: number }> {
  const { rows } = await deps.pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM retention_accounts()',
  );
  const totals = empty();
  let failed = 0;
  for (const { tenant_id } of rows) {
    try {
      const counts = await purgeAccount(deps.db, tenant_id, now);
      for (const key of Object.keys(totals) as (keyof PurgeCounts)[]) totals[key] += counts[key];
    } catch (err) {
      // Each batch commits on its own: what went is gone, the rest goes tomorrow night.
      failed += 1;
      deps.logger.warn(
        { err, tenant_id },
        'retention purge failed for an account; trying again tomorrow',
      );
    }
  }
  // Global tables (no tenant): sessions and one-time tokens past their expiry.
  const sessions = await deps.pool.query('DELETE FROM auth_sessions WHERE expires_at < $1', [now]);
  await deps.pool.query('DELETE FROM auth_verifications WHERE expires_at < $1', [now]);
  // Razorpay's deliveries are remembered only to skip repeats (D-110); Razorpay retries for a
  // day, so 90 days is plenty.
  await deps.pool.query(
    `DELETE FROM razorpay_events WHERE received_at < $1::timestamptz - interval '90 days'`,
    [now],
  );
  return { accounts: rows.length, failed, totals, sessions: sessions.rowCount ?? 0 };
}
