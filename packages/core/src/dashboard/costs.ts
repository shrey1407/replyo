import { schema, withTenant, type Db } from '@replyo/db';
import { sql } from 'drizzle-orm';

const { bots, tenants } = schema;

/**
 * AI costs per bot and day (ARCHITECTURE §12), from `llm_runs` — the record of every model
 * call, with tokens and cost but never text. Days end at midnight in the account's time zone
 * (EC-K01). Conversation costs are what the daily budget counts; reading content is separate
 * (D-057). Money stays in integers: millionths of a US dollar.
 */

export interface CostDay {
  /** YYYY-MM-DD in the account's time zone. */
  day: string;
  botId: string | null;
  conversationMicroUsd: number;
  contentMicroUsd: number;
  calls: number;
  replies: number;
  /** Calls to a model missing from the price table: their cost is unknown, not zero. */
  unpricedCalls: number;
}

export interface BotBudget {
  botId: string;
  name: string;
  dailyBudgetMicroUsd: number;
  /** Today's conversation costs, as the budget guard counts them. */
  usedTodayMicroUsd: number;
}

export async function costsByDay(
  db: Db,
  tenantId: string,
  options: { days?: number; botId?: string } = {},
): Promise<{ timezone: string; days: CostDay[]; budgets: BotBudget[] }> {
  const days = Math.min(Math.max(Math.trunc(options.days ?? 30), 1), 90);
  return withTenant(db, tenantId, async (tx) => {
    const [account] = await tx.select({ timezone: tenants.timezone }).from(tenants);
    const timezone = account?.timezone ?? 'Asia/Kolkata';
    const conversation = sql`(r.purpose IN ('reply', 'understand') OR r.conversation_id IS NOT NULL)`;
    const botFilter = options.botId ? sql`AND r.bot_id = ${options.botId}` : sql``;
    const startOfToday = sql`date_trunc('day', now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone}`;

    const { rows } = await tx.execute<{
      day: string;
      bot_id: string | null;
      conversation_micro_usd: string;
      content_micro_usd: string;
      calls: number;
      replies: number;
      unpriced: number;
    }>(sql`
      SELECT to_char(r.created_at AT TIME ZONE ${timezone}, 'YYYY-MM-DD') AS day,
             r.bot_id,
             coalesce(sum(r.cost_micro_usd) FILTER (WHERE ${conversation}), 0) AS conversation_micro_usd,
             coalesce(sum(r.cost_micro_usd) FILTER (WHERE NOT ${conversation}), 0) AS content_micro_usd,
             count(*)::int AS calls,
             count(*) FILTER (WHERE r.purpose = 'reply')::int AS replies,
             count(*) FILTER (WHERE r.cost_micro_usd IS NULL)::int AS unpriced
        FROM llm_runs r
       WHERE r.created_at >= ${startOfToday} - make_interval(days => ${days - 1})
             ${botFilter}
       GROUP BY 1, 2
       ORDER BY 1 DESC, 2`);

    const budgets = await tx.execute<{
      bot_id: string;
      name: string;
      daily_budget_micro_usd: string;
      used: string;
    }>(sql`
      SELECT b.id AS bot_id, b.name, b.daily_budget_micro_usd,
             coalesce((SELECT sum(r.cost_micro_usd) FROM llm_runs r
                        WHERE r.bot_id = b.id AND r.conversation_id IS NOT NULL
                          AND r.created_at >= ${startOfToday}), 0) AS used
        FROM ${bots} b
       WHERE b.deleted_at IS NULL ${options.botId ? sql`AND b.id = ${options.botId}` : sql``}
       ORDER BY b.created_at`);

    return {
      timezone,
      days: rows.map((r) => ({
        day: r.day,
        botId: r.bot_id,
        conversationMicroUsd: Number(r.conversation_micro_usd),
        contentMicroUsd: Number(r.content_micro_usd),
        calls: r.calls,
        replies: r.replies,
        unpricedCalls: r.unpriced,
      })),
      budgets: budgets.rows.map((b) => ({
        botId: b.bot_id,
        name: b.name,
        dailyBudgetMicroUsd: Number(b.daily_budget_micro_usd),
        usedTodayMicroUsd: Number(b.used),
      })),
    };
  });
}
