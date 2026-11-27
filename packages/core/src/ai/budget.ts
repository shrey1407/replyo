import { schema, type TenantTx } from '@replyo/db';
import { BUDGET_FALLBACK_PRICE } from '@replyo/llm';
import { and, eq, gte, ne, sql } from 'drizzle-orm';

const { llmRuns } = schema;

/**
 * What a bot's conversations have cost since midnight in the account's time zone, against its
 * daily budget (ARCHITECTURE §12, D-057): every model call for the bot except embeddings —
 * reading content in shouldn't let owners silence their own bot, and a question's search
 * vector costs a fraction of a cent. Counted by bot, not by conversation: erasing a customer
 * unlinks their calls, and that must not give the day's budget back. A call to a model with no
 * price counts at a deliberately high one, so the budget still stops it.
 */
export async function spentToday(tx: TenantTx, botId: string, timezone: string): Promise<number> {
  const p = BUDGET_FALLBACK_PRICE;
  const unpriced = sql`round(
    (${llmRuns.inputTokens} - ${llmRuns.cachedInputTokens}) * ${p.input}::numeric
    + ${llmRuns.cachedInputTokens} * ${p.cachedInput}::numeric
    + ${llmRuns.outputTokens} * ${p.output}::numeric)`;
  const [spent] = await tx
    .select({
      total: sql<string>`coalesce(sum(coalesce(${llmRuns.costMicroUsd}, ${unpriced})), 0)`,
    })
    .from(llmRuns)
    .where(
      and(
        eq(llmRuns.botId, botId),
        ne(llmRuns.purpose, 'embed'),
        gte(
          llmRuns.createdAt,
          sql`date_trunc('day', now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone}`,
        ),
      ),
    );
  return Number(spent?.total ?? 0);
}
