import { schema, withTenant, type Db } from '@replyo/db';
import { sql } from 'drizzle-orm';
import { spentToday } from '../ai/budget.js';
import { costRows, currentWaRates } from '../insights/insights.js';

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
  /** Today's spend as the budget guard counts it (ai/budget.ts): every call but embeddings. */
  usedTodayMicroUsd: number;
}

export interface AppCosts {
  /** telegram, whatsapp, web, or none: not in a customer chat (reading content, the CLI). */
  channelType: string;
  aiMicroUsd: number;
  aiReplies: number;
  waMessages: number;
  waCharged: number;
  waFreeTier: number;
  waFreeOther: number;
  waInr: number;
  waUnrated: number;
}

/**
 * The Costs page (Phase 4, extended in Phase 6, D-113): AI costs per bot and day, split by
 * app, WhatsApp's charges as Meta reported them priced in rupees, and today's budgets. Past
 * days come from the nightly rollup, the rest live (insights/rollups.ts).
 */
export async function costsByDay(
  db: Db,
  tenantId: string,
  options: { days?: number; botId?: string } = {},
): Promise<{
  timezone: string;
  days: CostDay[];
  budgets: BotBudget[];
  byApp: AppCosts[];
  waRates: Awaited<ReturnType<typeof currentWaRates>>;
}> {
  const report = await costRows(db, tenantId, {
    days: options.days ?? 30,
    ...(options.botId ? { botId: options.botId } : {}),
  });
  const days = new Map<string, CostDay>();
  const apps = new Map<string, AppCosts>();
  for (const r of report.rows) {
    const key = `${r.day}|${r.botId ?? ''}`;
    const day = days.get(key) ?? {
      day: r.day,
      botId: r.botId,
      conversationMicroUsd: 0,
      contentMicroUsd: 0,
      calls: 0,
      replies: 0,
      unpricedCalls: 0,
    };
    if (r.channelType === 'none') day.contentMicroUsd += r.aiMicroUsd;
    else day.conversationMicroUsd += r.aiMicroUsd;
    day.calls += r.aiCalls;
    day.replies += r.aiReplies;
    day.unpricedCalls += r.unpricedCalls;
    if (r.aiCalls > 0) days.set(key, day);
    const app = apps.get(r.channelType) ?? {
      channelType: r.channelType,
      aiMicroUsd: 0,
      aiReplies: 0,
      waMessages: 0,
      waCharged: 0,
      waFreeTier: 0,
      waFreeOther: 0,
      waInr: 0,
      waUnrated: 0,
    };
    app.aiMicroUsd += r.aiMicroUsd;
    app.aiReplies += r.aiReplies;
    app.waMessages += r.waMessages;
    app.waCharged += r.waCharged;
    app.waFreeTier += r.waFreeTier;
    app.waFreeOther += r.waFreeOther;
    app.waInr += r.waInr;
    app.waUnrated += r.waUnrated;
    apps.set(r.channelType, app);
  }

  const budgets = await withTenant(db, tenantId, async (tx) => {
    const [account] = await tx.select({ timezone: tenants.timezone }).from(tenants);
    const timezone = account?.timezone ?? 'Asia/Kolkata';
    const { rows } = await tx.execute<{
      bot_id: string;
      name: string;
      daily_budget_micro_usd: string;
    }>(sql`
      SELECT b.id AS bot_id, b.name, b.daily_budget_micro_usd
        FROM ${bots} b
       WHERE b.deleted_at IS NULL ${options.botId ? sql`AND b.id = ${options.botId}` : sql``}
       ORDER BY b.created_at`);
    const list: BotBudget[] = [];
    // Counted exactly as the AI turn's own guard counts it (ai/budget.ts), so the page shows the
    // bot over its budget exactly when it stops: an erased customer's calls still count, and a
    // call to a model with no price counts at the guard's high stand-in price.
    for (const b of rows) {
      list.push({
        botId: b.bot_id,
        name: b.name,
        dailyBudgetMicroUsd: Number(b.daily_budget_micro_usd),
        usedTodayMicroUsd: await spentToday(tx, b.bot_id, timezone),
      });
    }
    return list;
  });

  return {
    timezone: report.timezone,
    days: [...days.values()],
    budgets,
    byApp: [...apps.values()].sort((a, b) => b.aiMicroUsd - a.aiMicroUsd),
    waRates: await currentWaRates(db),
  };
}
