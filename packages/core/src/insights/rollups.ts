import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { sql, type SQL } from 'drizzle-orm';
import type pg from 'pg';
import { WEB_TEST_PREFIX } from '../identity.js';

const { tenants } = schema;

/**
 * Insights' and costs' numbers (Phase 6, D-112, D-113), worked out the same way twice: each
 * night for the days since the last run (into conversation_facts and daily_costs), and live
 * for the days after that, so "today" is always current and a range never double-counts.
 * Days are the account's own (midnight in its time zone, EC-K01). Test chats don't count.
 */

/** Not the team's own test chat from the builder (the contact `alias` stands for). */
export const notTestChat = (alias: string): SQL =>
  sql`${sql.raw(alias)}.external_id NOT LIKE ${`${WEB_TEST_PREFIX}%`}`;

/**
 * A model call (the `llm_runs` row `alias` stands for) that was a reply sent to a customer: as
 * the plan's monthly count counts them (billing.ts usageIn). Tool rounds and replies held back
 * are 'reply' calls too, with another outcome.
 */
export const aiReplySent = (alias: string): SQL =>
  sql`${sql.raw(alias)}.purpose = 'reply' AND ${sql.raw(alias)}.outcome = 'replied'`;

/** One row per conversation and day with a customer message, for [from, to). */
export function factsSql(timezone: string, from: Date, to: Date): SQL {
  const day = (column: SQL) => sql`(${column} AT TIME ZONE ${timezone})::date`;
  return sql`
    WITH firsts AS (
      SELECT m.conversation_id, ${day(sql`m.created_at`)} AS day,
             min(m.created_at) AS first_customer_at
        FROM messages m
       WHERE m.direction = 'inbound' AND m.author = 'customer' AND m.purpose = 'conversation'
         AND m.created_at >= ${from.toISOString()}::timestamptz
         AND m.created_at < ${to.toISOString()}::timestamptz
       GROUP BY 1, 2
    )
    SELECT f.conversation_id, f.day::text AS day, c.bot_id, ch.type AS channel_type,
           f.first_customer_at,
           (SELECT round(extract(epoch FROM min(o.created_at) - f.first_customer_at)::numeric, 3)
              FROM messages o
             WHERE o.conversation_id = f.conversation_id AND o.direction = 'outbound'
               AND o.author IN ('ai', 'agent') AND o.purpose = 'conversation'
               AND o.created_at >= f.first_customer_at
               AND ${day(sql`o.created_at`)} = f.day) AS first_reply_seconds,
           (SELECT count(*) FROM messages o
             WHERE o.conversation_id = f.conversation_id AND o.direction = 'outbound'
               AND o.author = 'ai' AND o.purpose = 'conversation'
               AND ${day(sql`o.created_at`)} = f.day)::int AS ai_replies,
           (SELECT count(*) FROM messages o
             WHERE o.conversation_id = f.conversation_id AND o.direction = 'outbound'
               AND o.author = 'agent' AND ${day(sql`o.created_at`)} = f.day)::int AS agent_replies,
           EXISTS (SELECT 1 FROM handoffs h
                    WHERE h.conversation_id = f.conversation_id
                      AND ${day(sql`h.created_at`)} = f.day) AS handed_off,
           (SELECT round(extract(epoch FROM min(h.claimed_at - h.created_at))::numeric, 3)
              FROM handoffs h
             WHERE h.conversation_id = f.conversation_id AND h.claimed_at IS NOT NULL
               AND ${day(sql`h.created_at`)} = f.day) AS pickup_seconds
      FROM firsts f
      JOIN conversations c ON c.id = f.conversation_id
      JOIN channels ch ON ch.id = c.channel_id
      JOIN contacts ct ON ct.id = c.contact_id
     WHERE ${notTestChat('ct')}`;
}

/**
 * Costs per day, bot and app, for [from, to). The AI from `llm_runs` (no conversation: reading
 * content or a question from the command line, app 'none'). WhatsApp from what Meta said about
 * each message it delivered (`payload.pricing`, D-021): charged (type "regular"), free in the
 * monthly free tier, or free for another reason; charged ones priced from the dated rupee list
 * in force that day, and counted apart when the list has no rate.
 */
export function costsSql(timezone: string, from: Date, to: Date): SQL {
  const day = (column: SQL) => sql`(${column} AT TIME ZONE ${timezone})::date`;
  const window = (column: SQL) =>
    sql`${column} >= ${from.toISOString()}::timestamptz AND ${column} < ${to.toISOString()}::timestamptz`;
  return sql`
    WITH ai AS (
      SELECT ${day(sql`r.created_at`)} AS day, r.bot_id, coalesce(ch.type, 'none') AS channel_type,
             coalesce(sum(r.cost_micro_usd), 0)::bigint AS ai_micro_usd,
             count(*)::int AS ai_calls,
             count(*) FILTER (WHERE ${aiReplySent('r')})::int AS ai_replies,
             count(*) FILTER (WHERE r.cost_micro_usd IS NULL)::int AS unpriced_calls
        FROM llm_runs r
        LEFT JOIN conversations c ON c.id = r.conversation_id
        LEFT JOIN channels ch ON ch.id = c.channel_id
       WHERE ${window(sql`r.created_at`)}
       GROUP BY 1, 2, 3
    ), wa_sent AS (
      SELECT ${day(sql`m.created_at`)} AS day, c.bot_id, m.payload -> 'pricing' AS pricing
        FROM messages m
        JOIN channels ch ON ch.id = m.channel_id AND ch.type = 'whatsapp'
        JOIN conversations c ON c.id = m.conversation_id
       WHERE m.direction = 'outbound' AND m.status NOT IN ('failed', 'cancelled')
         AND ${window(sql`m.created_at`)}
    ), wa_told AS (
      SELECT w.day, w.bot_id, w.pricing ->> 'category' AS category,
             coalesce(w.pricing ->> 'type' = 'regular'
                      OR (w.pricing ->> 'type' IS NULL AND (w.pricing ->> 'billable')::boolean),
                      false) AS charged,
             (w.pricing IS NOT NULL) AS known,
             coalesce(w.pricing ->> 'subtype' = 'free_tier', false) AS free_tier
        FROM wa_sent w
    ), wa AS (
      SELECT w.day, w.bot_id, 'whatsapp'::text AS channel_type,
             count(*)::int AS wa_messages,
             count(*) FILTER (WHERE w.charged)::int AS wa_charged,
             count(*) FILTER (WHERE w.known AND NOT w.charged AND w.free_tier)::int AS wa_free_tier,
             count(*) FILTER (WHERE w.known AND NOT w.charged AND NOT w.free_tier)::int AS wa_free_other,
             coalesce(sum(rate.inr) FILTER (WHERE w.charged), 0)::numeric(14, 4) AS wa_inr,
             count(*) FILTER (WHERE w.charged AND rate.inr IS NULL)::int AS wa_unrated
        FROM wa_told w
        LEFT JOIN LATERAL (
          SELECT r.inr_per_message AS inr FROM wa_rates r
           WHERE r.market = 'IN' AND r.category = w.category AND r.effective_from <= w.day
           ORDER BY r.effective_from DESC LIMIT 1) rate ON true
       GROUP BY 1, 2, 3
    )
    SELECT x.day::text AS day, x.bot_id, x.channel_type,
           sum(x.ai_micro_usd)::bigint AS ai_micro_usd, sum(x.ai_calls)::int AS ai_calls,
           sum(x.ai_replies)::int AS ai_replies, sum(x.unpriced_calls)::int AS unpriced_calls,
           sum(x.wa_messages)::int AS wa_messages, sum(x.wa_charged)::int AS wa_charged,
           sum(x.wa_free_tier)::int AS wa_free_tier, sum(x.wa_free_other)::int AS wa_free_other,
           sum(x.wa_inr)::numeric(14, 4) AS wa_inr, sum(x.wa_unrated)::int AS wa_unrated
      FROM (
        SELECT day, bot_id, channel_type, ai_micro_usd, ai_calls, ai_replies, unpriced_calls,
               0 AS wa_messages, 0 AS wa_charged, 0 AS wa_free_tier, 0 AS wa_free_other,
               0::numeric AS wa_inr, 0 AS wa_unrated
          FROM ai
        UNION ALL
        SELECT day, bot_id, channel_type, 0, 0, 0, 0,
               wa_messages, wa_charged, wa_free_tier, wa_free_other, wa_inr, wa_unrated
          FROM wa
      ) x
     GROUP BY x.day, x.bot_id, x.channel_type`;
}

/** The account's time zone, today in it, and where the rollups end. */
export async function accountDays(
  tx: TenantTx,
  now: Date,
): Promise<{ timezone: string; today: string; rolledUntil: string | null }> {
  const [account] = await tx
    .select({ timezone: tenants.timezone, rolledUntil: tenants.insightsRolledUntil })
    .from(tenants);
  const timezone = account?.timezone ?? 'Asia/Kolkata';
  const { rows } = await tx.execute<{ today: string }>(
    sql`SELECT (${now.toISOString()}::timestamptz AT TIME ZONE ${timezone})::date::text AS today`,
  );
  return { timezone, today: rows[0]!.today, rolledUntil: account?.rolledUntil ?? null };
}

/** The first moment of a day (YYYY-MM-DD) in a time zone. */
export async function startOf(tx: TenantTx, day: string, timezone: string): Promise<Date> {
  const { rows } = await tx.execute<{ at: Date }>(
    sql`SELECT (${day}::date::timestamp AT TIME ZONE ${timezone}) AS at`,
  );
  return new Date(rows[0]!.at);
}

/** YYYY-MM-DD plus n days. */
export const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** How far back the first rollup of an account reaches. */
export const FIRST_ROLLUP_DAYS = 90;

/** The rollups' own space of advisory locks (with the account's hash): an arbitrary constant. */
export const ROLLUP_LOCK = 61_120_423;

/**
 * Rolls one account up to the start of today: the days since the last run (the last one again,
 * for anything that changed after midnight), or the last 90 days the first time.
 */
export async function rollupAccount(
  db: Db,
  tenantId: string,
  now: Date = new Date(),
): Promise<{ facts: number; costs: number; from: string; until: string } | null> {
  return withTenant(db, tenantId, async (tx) => {
    // One rollup per account at a time, without locking the account's row for the whole run
    // (plan checks, settings and webhooks all read or update it meanwhile).
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${ROLLUP_LOCK}::int, hashtext(${tenantId}::text))`,
    );
    const [account] = await tx.select({ id: tenants.id }).from(tenants);
    if (!account) return null;
    const { timezone, today, rolledUntil } = await accountDays(tx, now);
    const fromDay = rolledUntil ? addDays(rolledUntil, -1) : addDays(today, -FIRST_ROLLUP_DAYS);
    if (fromDay >= today) return { facts: 0, costs: 0, from: fromDay, until: today };
    const from = await startOf(tx, fromDay, timezone);
    const to = await startOf(tx, today, timezone);

    const facts = await tx.execute(sql`
      INSERT INTO conversation_facts AS cf
        (tenant_id, conversation_id, day, bot_id, channel_type, first_customer_at,
         first_reply_seconds, ai_replies, agent_replies, handed_off, pickup_seconds, computed_at)
      SELECT ${tenantId}::uuid, f.conversation_id, f.day::date, f.bot_id, f.channel_type,
             f.first_customer_at, f.first_reply_seconds, f.ai_replies, f.agent_replies,
             f.handed_off, f.pickup_seconds, now()
        FROM (${factsSql(timezone, from, to)}) f
      ON CONFLICT (tenant_id, conversation_id, day) DO UPDATE SET
        bot_id = excluded.bot_id, channel_type = excluded.channel_type,
        first_customer_at = excluded.first_customer_at,
        first_reply_seconds = excluded.first_reply_seconds, ai_replies = excluded.ai_replies,
        agent_replies = excluded.agent_replies, handed_off = excluded.handed_off,
        pickup_seconds = excluded.pickup_seconds, computed_at = excluded.computed_at`);

    // Whole days are worked out again: what was there for them is replaced.
    await tx.execute(
      sql`DELETE FROM daily_costs WHERE day >= ${fromDay}::date AND day < ${today}::date`,
    );
    const costs = await tx.execute(sql`
      INSERT INTO daily_costs
        (tenant_id, day, bot_id, channel_type, ai_micro_usd, ai_calls, ai_replies, unpriced_calls,
         wa_messages, wa_charged, wa_free_tier, wa_free_other, wa_inr, wa_unrated, computed_at)
      SELECT ${tenantId}::uuid, c.day::date, c.bot_id, c.channel_type, c.ai_micro_usd, c.ai_calls,
             c.ai_replies, c.unpriced_calls, c.wa_messages, c.wa_charged, c.wa_free_tier,
             c.wa_free_other, c.wa_inr, c.wa_unrated, now()
        FROM (${costsSql(timezone, from, to)}) c`);

    // Moved on only from where this run started: if an operator wound it back meanwhile (a
    // back-dated WhatsApp rate, admin:wa-rate), the next run redoes those days.
    await tx.execute(sql`
      UPDATE tenants SET insights_rolled_until = ${today}::date
       WHERE id = ${tenantId} AND insights_rolled_until IS NOT DISTINCT FROM ${rolledUntil}::date`);
    return { facts: facts.rowCount ?? 0, costs: costs.rowCount ?? 0, from: fromDay, until: today };
  });
}

/** The nightly run: every account, one at a time; one that fails doesn't stop the rest. */
export async function rollupAll(
  deps: { db: Db; pool: pg.Pool },
  now: Date = new Date(),
): Promise<{ accounts: number; facts: number; costs: number; failed: number }> {
  const { rows } = await deps.pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM retention_accounts()',
  );
  const totals = { accounts: 0, facts: 0, costs: 0, failed: 0 };
  for (const { tenant_id } of rows) {
    try {
      const result = await rollupAccount(deps.db, tenant_id, now);
      if (!result) continue;
      totals.accounts += 1;
      totals.facts += result.facts;
      totals.costs += result.costs;
    } catch {
      // Tried again tomorrow night: its watermark didn't move, so nothing is skipped.
      totals.failed += 1;
    }
  }
  return totals;
}
