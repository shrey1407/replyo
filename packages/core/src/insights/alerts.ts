import { schema, withTenant, type Db } from '@replyo/db';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { ownersOf } from '../accounts/lifecycle.js';
import { spentToday } from '../ai/budget.js';
import { cachedPlans, entitlementsIn, monthStart, usageIn } from '../billing/billing.js';
import { budgetAlertMessage, planRepliesAlertMessage, type MailMessage } from '../mail.js';
import type { AlertMailer } from '../skills/housekeeping.js';
import { accountDays } from './rollups.js';

const { bots, tenants } = schema;

/**
 * Usage emails (Phase 6, D-113): when a bot has used 80 % and then 100 % of its daily AI
 * budget, and when the account has used 80 % and 100 % of its plan's AI replies this month.
 * Each goes to the owners once per bot and day, or per month: usage_alerts remembers which
 * went, written only after the email left (a failed one is tried again next time).
 */

export const ALERT_THRESHOLDS = [80, 100] as const;
type Threshold = (typeof ALERT_THRESHOLDS)[number];

interface Due {
  kind: 'bot_budget' | 'ai_replies';
  subjectId: string;
  period: string;
  threshold: Threshold;
  message: (owner: { name: string; email: string }) => MailMessage;
}

/** The highest threshold reached, if any: 100 says everything 80 would, so it goes alone. */
function reached(used: number, max: number): Threshold | null {
  if (max <= 0) return null;
  const share = (used / max) * 100;
  if (share >= 100) return 100;
  if (share >= 80) return 80;
  return null;
}

export async function usageAlertsFor(
  deps: { db: Db; mailer?: AlertMailer },
  tenantId: string,
  now: Date = new Date(),
): Promise<number> {
  const plans = await cachedPlans(deps.db);
  const due = await withTenant(deps.db, tenantId, async (tx) => {
    const { timezone } = await accountDays(tx, now);
    const [account] = await tx.select({ name: tenants.name }).from(tenants);
    const list: Due[] = [];
    const budgets = await tx.execute<{ id: string; name: string; budget: string }>(sql`
      SELECT b.id, b.name, b.daily_budget_micro_usd AS budget
        FROM ${bots} b
       WHERE b.deleted_at IS NULL AND b.daily_budget_micro_usd > 0`);
    // Today as the budget guard sees it: the database's clock (fixed for this transaction, as
    // in spentToday), in the account's time zone.
    const { rows: clock } = await tx.execute<{ today: string }>(
      sql`SELECT (now() AT TIME ZONE ${timezone})::date::text AS today`,
    );
    for (const b of budgets.rows) {
      // Counted exactly as the AI turn's own guard counts it (ai/budget.ts): the 100 % email
      // goes when the bot stops, and erasing a customer doesn't give the day's budget back.
      const used = await spentToday(tx, b.id, timezone);
      const threshold = reached(used, Number(b.budget));
      if (!threshold) continue;
      list.push({
        kind: 'bot_budget',
        subjectId: b.id,
        period: clock[0]!.today,
        threshold,
        message: (owner) =>
          budgetAlertMessage({
            to: owner.email,
            name: owner.name,
            botName: b.name,
            usedMicroUsd: used,
            budgetMicroUsd: Number(b.budget),
            threshold,
          }),
      });
    }
    const standing = await entitlementsIn(tx, plans, now);
    const usage = await usageIn(tx, now);
    const threshold = reached(usage.aiReplies, standing.limits.aiReplies);
    if (threshold) {
      list.push({
        kind: 'ai_replies',
        subjectId: tenantId,
        // The month usageIn counts (billing's, in UTC), not the account's own: on the 1st in
        // India, before 05:30, last month's replies would otherwise be filed under the new
        // month, and the new month's own email would never go.
        period: monthStart(now).toISOString().slice(0, 7),
        threshold,
        message: (owner) =>
          planRepliesAlertMessage({
            to: owner.email,
            name: owner.name,
            accountName: account?.name ?? 'your account',
            planName: standing.plan.name,
            used: usage.aiReplies,
            max: standing.limits.aiReplies,
            threshold,
          }),
      });
    }
    // Only what hasn't gone yet (a 100 % alert also covers the 80 % one of the same period).
    const sent = await tx.execute<{
      kind: string;
      subject_id: string;
      period: string;
      threshold: number;
    }>(sql`SELECT kind, subject_id, period, threshold FROM usage_alerts`);
    return list.filter(
      (d) =>
        !sent.rows.some(
          (s) =>
            s.kind === d.kind &&
            s.subject_id === d.subjectId &&
            s.period === d.period &&
            s.threshold >= d.threshold,
        ),
    );
  });
  if (due.length === 0 || !deps.mailer) return 0;
  const owners = await ownersOf(deps.db, tenantId);
  let sentCount = 0;
  for (const alert of due) {
    try {
      for (const owner of owners) await deps.mailer.send(alert.message(owner));
    } catch {
      continue; // Tried again on the next run.
    }
    await withTenant(deps.db, tenantId, (tx) =>
      tx.execute(sql`
        INSERT INTO usage_alerts (tenant_id, kind, subject_id, period, threshold)
        VALUES (${tenantId}::uuid, ${alert.kind}, ${alert.subjectId}::uuid, ${alert.period},
                ${alert.threshold})
        ON CONFLICT DO NOTHING`),
    );
    sentCount += 1;
  }
  return sentCount;
}

/** Every account, every five minutes (the worker's maintenance queue). */
export async function runUsageAlerts(
  deps: { db: Db; pool: pg.Pool; mailer?: AlertMailer },
  now: Date = new Date(),
): Promise<{ sent: number }> {
  if (!deps.mailer) return { sent: 0 };
  const { rows } = await deps.pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM retention_accounts()',
  );
  let sent = 0;
  for (const { tenant_id } of rows) {
    try {
      sent += await usageAlertsFor(deps, tenant_id, now);
    } catch {
      // One account's trouble doesn't hold up the others; it is tried again in five minutes.
    }
  }
  return { sent };
}
