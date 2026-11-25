import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, asc, count, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import type pg from 'pg';
import type { RazorpayClient, RazorpaySubscription } from './razorpay.js';

const { bots, invitations, llmRuns, memberships, plans, subscriptions, tenants } = schema;

/**
 * Plans and billing (Phase 6, D-110, D-111). What an account may use comes from its plan and
 * its billing state; the billing state comes only from Razorpay — from its own API, asked
 * after a signed webhook or when an owner presses "Check again" — never from the browser.
 *
 *   trialing ──pays──▶ active ⇄ past_due (Razorpay retrying)
 *                        │            └─gives up──▶ halted ──7 days──▶ (lapsed)
 *                        └─cancels──▶ cancelled ──end of the paid month──▶ (lapsed)
 *
 * Lapsed (or a trial that ran out): the account keeps everything, but adds nothing — no bots,
 * no people — and its bots answer no one until a plan is paid for. "comp" accounts (the demo
 * ones) are given a plan by Replyo and never billed.
 */

/** Days of grace once Razorpay gives up on a payment, before the bots stop. */
export const GRACE_DAYS = 7;

export const BILLING_STATES = [
  'trialing',
  'active',
  'past_due',
  'halted',
  'cancelled',
  'lapsed',
  'comp',
] as const;
export type BillingState = (typeof BILLING_STATES)[number];

export interface Plan {
  id: string;
  name: string;
  pricePaise: number;
  botsMax: number;
  aiRepliesMax: number;
  membersMax: number;
  razorpayPlanId: string | null;
}

export interface AccountBilling {
  planId: string;
  billingState: BillingState;
  trialEndsAt: Date;
  paidUntil: Date | null;
  graceUntil: Date | null;
}

export interface Limits {
  bots: number;
  aiReplies: number;
  members: number;
}

/** Why nothing may be used: the trial ran out, a payment failed for good, or it was cancelled. */
export type LapseReason = 'trial_ended' | 'payment_failed' | 'cancelled' | 'lapsed';

export type BillingErrorCode =
  | 'plan_limit'
  | 'no_such_plan'
  | 'billing_off'
  | 'already_subscribed'
  | 'no_subscription'
  | 'razorpay_failed';

export class BillingError extends Error {
  constructor(
    readonly code: BillingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BillingError';
  }
}

const NONE: Limits = { bots: 0, aiReplies: 0, members: 0 };

/**
 * What the account may use now. A pure function of its billing row and the clock, so every
 * check — adding a bot, inviting someone, an AI reply — agrees, and the tests can move time.
 */
export function limitsNow(
  billing: AccountBilling,
  plan: Plan,
  trial: Plan,
  now: Date = new Date(),
): { limits: Limits; lapsed: LapseReason | null } {
  const of = (p: Plan) => ({
    limits: { bots: p.botsMax, aiReplies: p.aiRepliesMax, members: p.membersMax },
    lapsed: null,
  });
  const none = (reason: LapseReason) => ({ limits: NONE, lapsed: reason });
  switch (billing.billingState) {
    case 'comp':
    case 'active':
    case 'past_due':
      return of(plan);
    case 'trialing':
      return now < billing.trialEndsAt ? of(trial) : none('trial_ended');
    case 'halted':
      return billing.graceUntil && now < billing.graceUntil ? of(plan) : none('payment_failed');
    case 'cancelled':
      return billing.paidUntil && now < billing.paidUntil ? of(plan) : none('cancelled');
    case 'lapsed':
      return none('lapsed');
  }
}

/** The first moment of this calendar month, in UTC: AI replies count from here. */
export const monthStart = (now: Date = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

let cached: { at: number; plans: Plan[] } | undefined;

/** The plans, read at most once a minute: they change only with a migration or a first checkout. */
export async function cachedPlans(db: Db): Promise<Plan[]> {
  if (cached && Date.now() - cached.at < 60_000) return cached.plans;
  const plansNow = await listPlans(db);
  cached = { at: Date.now(), plans: plansNow };
  return plansNow;
}

export async function listPlans(db: Db): Promise<Plan[]> {
  return db
    .select({
      id: plans.id,
      name: plans.name,
      pricePaise: plans.pricePaise,
      botsMax: plans.botsMax,
      aiRepliesMax: plans.aiRepliesMax,
      membersMax: plans.membersMax,
      razorpayPlanId: plans.razorpayPlanId,
    })
    .from(plans)
    .orderBy(asc(plans.sort));
}

async function billingRow(tx: TenantTx): Promise<AccountBilling> {
  const [row] = await tx
    .select({
      planId: tenants.planId,
      billingState: tenants.billingState,
      trialEndsAt: tenants.trialEndsAt,
      paidUntil: tenants.paidUntil,
      graceUntil: tenants.graceUntil,
    })
    .from(tenants);
  if (!row) throw new BillingError('no_such_plan', 'No such account.');
  return row;
}

/** What the account uses now: bots, people (and open invitations), AI replies this month. */
export async function usageIn(tx: TenantTx, now: Date = new Date()): Promise<Limits> {
  const [botCount] = await tx.select({ n: count() }).from(bots).where(isNull(bots.deletedAt));
  const [people] = await tx.select({ n: count() }).from(memberships);
  const [invited] = await tx
    .select({ n: count() })
    .from(invitations)
    .where(
      and(
        isNull(invitations.acceptedAt),
        isNull(invitations.revokedAt),
        gte(invitations.expiresAt, now),
      ),
    );
  const [replies] = await tx
    .select({ n: count() })
    .from(llmRuns)
    .where(
      and(
        eq(llmRuns.purpose, 'reply'),
        eq(llmRuns.outcome, 'replied'),
        gte(llmRuns.createdAt, monthStart(now)),
      ),
    );
  return {
    bots: botCount?.n ?? 0,
    members: (people?.n ?? 0) + (invited?.n ?? 0),
    aiReplies: replies?.n ?? 0,
  };
}

/** The plan, limits and usage of the account, inside its RLS scope. */
export async function entitlementsIn(tx: TenantTx, allPlans: Plan[], now: Date = new Date()) {
  const billing = await billingRow(tx);
  const plan = allPlans.find((p) => p.id === billing.planId)!;
  const trial = allPlans.find((p) => p.id === 'trial')!;
  const { limits, lapsed } = limitsNow(billing, plan, trial, now);
  return { billing, plan: billing.billingState === 'trialing' ? trial : plan, limits, lapsed };
}

/**
 * Refuses one more bot or person over the plan: "plan_limit", with words for the owner.
 * Called inside the transaction that adds it, so two at once can't both squeeze in.
 */
export async function assertRoomFor(
  tx: TenantTx,
  allPlans: Plan[],
  what: 'bot' | 'member',
  now: Date = new Date(),
): Promise<void> {
  // One check at a time per account: the account's row is the lock.
  await tx.execute(sql`SELECT 1 FROM tenants FOR UPDATE`);
  const { limits, lapsed, plan } = await entitlementsIn(tx, allPlans, now);
  const usage = await usageIn(tx, now);
  const used = what === 'bot' ? usage.bots : usage.members;
  const max = what === 'bot' ? limits.bots : limits.members;
  if (used < max) return;
  if (lapsed) {
    throw new BillingError(
      'plan_limit',
      lapsed === 'trial_ended'
        ? 'Your free trial has ended. Choose a plan on the Billing page to add more.'
        : 'This account has no paid plan right now. Choose one on the Billing page to add more.',
    );
  }
  throw new BillingError(
    'plan_limit',
    what === 'bot'
      ? `The ${plan.name} plan has ${max} bot${max === 1 ? '' : 's'}. Choose a bigger plan on the Billing page.`
      : `The ${plan.name} plan has room for ${max} people, counting invitations. Choose a bigger plan on the Billing page.`,
  );
}

/** For an AI reply: whether the account may send one more this month. */
export async function mayReply(
  tx: TenantTx,
  allPlans: Plan[],
  now: Date = new Date(),
): Promise<boolean> {
  const { limits } = await entitlementsIn(tx, allPlans, now);
  if (limits.aiReplies === 0) return false;
  const usage = await usageIn(tx, now);
  return usage.aiReplies < limits.aiReplies;
}

export interface BillingDependencies {
  db: Db;
  pool: pg.Pool;
  /** Null when Razorpay isn't set up on this server: trials and comp accounts only. */
  razorpay: RazorpayClient | null;
}

const at = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000));

/**
 * The plan's ID in Razorpay, registering it the first time (test mode). The app can't change
 * the plans table; a narrow database function records the ID, once.
 */
async function razorpayPlanOf(deps: BillingDependencies, plan: Plan): Promise<string> {
  if (plan.razorpayPlanId) return plan.razorpayPlanId;
  if (!deps.razorpay)
    throw new BillingError('billing_off', 'Billing is not set up on this server.');
  const created = await deps.razorpay.createPlan({
    name: `Replyo ${plan.name}`,
    amountPaise: plan.pricePaise,
    notes: { replyo_plan: plan.id },
  });
  const { rows } = await deps.pool.query<{ razorpay_plan_id: string }>(
    'SELECT register_razorpay_plan($1, $2) AS razorpay_plan_id',
    [plan.id, created.id],
  );
  return rows[0]!.razorpay_plan_id;
}

/**
 * "Choose a plan": a subscription on Razorpay, and its hosted page, where the owner pays.
 * Nothing changes here until Razorpay says it was paid.
 */
export async function startCheckout(
  deps: BillingDependencies,
  tenantId: string,
  input: { planId: string; userId: string },
): Promise<{ url: string }> {
  if (!deps.razorpay)
    throw new BillingError('billing_off', 'Billing is not set up on this server.');
  const allPlans = await listPlans(deps.db);
  const plan = allPlans.find((p) => p.id === input.planId && p.pricePaise > 0);
  if (!plan) throw new BillingError('no_such_plan', 'There is no such plan.');
  const current = await latestSubscription(deps.db, tenantId);
  if (current && ['authenticated', 'active', 'pending', 'halted'].includes(current.status)) {
    throw new BillingError(
      'already_subscribed',
      'This account already has a plan: switch plans instead.',
    );
  }
  // The same unfinished checkout, if it's recent: one page, not one per click.
  if (
    current?.status === 'created' &&
    current.planId === plan.id &&
    current.shortUrl &&
    Date.now() - current.createdAt.getTime() < 3_600_000
  ) {
    return { url: current.shortUrl };
  }
  const razorpayPlanId = await razorpayPlanOf(deps, plan);
  const created = await deps.razorpay.createSubscription({
    planId: razorpayPlanId,
    notes: { replyo_account: tenantId, replyo_plan: plan.id },
  });
  if (!created.short_url) {
    throw new BillingError('razorpay_failed', "Razorpay didn't give a page to pay on.");
  }
  await withTenant(deps.db, tenantId, (tx) =>
    tx.insert(subscriptions).values({
      tenantId,
      planId: plan.id,
      razorpaySubscriptionId: created.id,
      status: created.status,
      shortUrl: created.short_url,
      createdBy: input.userId,
    }),
  );
  return { url: created.short_url };
}

export interface SubscriptionView {
  id: string;
  planId: string;
  status: string;
  shortUrl: string | null;
  currentEnd: Date | null;
  cancelsAtCycleEnd: boolean;
  createdAt: Date;
  razorpaySubscriptionId: string;
}

export async function latestSubscription(
  db: Db,
  tenantId: string,
): Promise<SubscriptionView | null> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        id: subscriptions.id,
        planId: subscriptions.planId,
        status: subscriptions.status,
        shortUrl: subscriptions.shortUrl,
        currentEnd: subscriptions.currentEnd,
        cancelsAtCycleEnd: subscriptions.cancelsAtCycleEnd,
        createdAt: subscriptions.createdAt,
        razorpaySubscriptionId: subscriptions.razorpaySubscriptionId,
      })
      .from(subscriptions)
      .orderBy(desc(subscriptions.createdAt))
      .limit(1),
  );
  return row ?? null;
}

/**
 * Applies what Razorpay says a subscription is now. The account follows its newest
 * subscription only; an older one (replaced) is recorded but changes nothing.
 */
export async function applySubscription(
  db: Db,
  tenantId: string,
  entity: RazorpaySubscription,
  now: Date = new Date(),
): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM tenants FOR UPDATE`);
    const [ours] = await tx
      .select({ planId: plans.id })
      .from(plans)
      .where(eq(plans.razorpayPlanId, entity.plan_id));
    const [row] = await tx
      .update(subscriptions)
      .set({
        status: entity.status,
        ...(ours ? { planId: ours.planId } : {}),
        currentStart: at(entity.current_start),
        currentEnd: at(entity.current_end),
        paidCount: entity.paid_count,
        endedAt: at(entity.ended_at),
        syncedAt: now,
      })
      .where(eq(subscriptions.razorpaySubscriptionId, entity.id))
      .returning({
        id: subscriptions.id,
        planId: subscriptions.planId,
        cancels: subscriptions.cancelsAtCycleEnd,
      });
    if (!row) return;
    const [newest] = await tx
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .orderBy(desc(subscriptions.createdAt))
      .limit(1);
    if (newest?.id !== row.id) return;

    const paidUntil = at(entity.current_end);
    let change: Partial<typeof tenants.$inferInsert> | null = null;
    switch (entity.status) {
      case 'authenticated':
      case 'active':
        change = {
          planId: row.planId,
          billingState: row.cancels ? 'cancelled' : 'active',
          paidUntil,
          graceUntil: null,
        };
        break;
      case 'pending':
        change = { planId: row.planId, billingState: 'past_due', paidUntil };
        break;
      case 'halted': {
        const [current] = await tx.select({ graceUntil: tenants.graceUntil }).from(tenants);
        change = {
          planId: row.planId,
          billingState: 'halted',
          graceUntil: current?.graceUntil ?? new Date(now.getTime() + GRACE_DAYS * 86_400_000),
        };
        break;
      }
      case 'cancelled':
      case 'completed':
      case 'expired':
        change = { billingState: 'cancelled', ...(paidUntil ? { paidUntil } : {}) };
        break;
      case 'paused':
        change = { billingState: 'lapsed' };
        break;
      case 'created':
        break;
    }
    if (change) await tx.update(tenants).set(change).where(eq(tenants.id, tenantId));
  });
}

/** Asks Razorpay for the account's newest subscription and applies it ("Check again"). */
export async function syncLatest(deps: BillingDependencies, tenantId: string): Promise<void> {
  if (!deps.razorpay) return;
  const latest = await latestSubscription(deps.db, tenantId);
  if (!latest) return;
  const entity = await deps.razorpay.fetchSubscription(latest.razorpaySubscriptionId);
  await applySubscription(deps.db, tenantId, entity);
}

/**
 * One webhook delivery, already proven to be Razorpay's (the signature). Whatever it says, the
 * subscription is fetched from Razorpay's API and that is applied: deliveries may come late,
 * twice, or out of order, and the answer is the same. Each event ID is recorded after it is
 * acted on; a repeat is skipped.
 */
export async function handleRazorpayEvent(
  deps: BillingDependencies,
  input: { eventId: string; body: unknown },
): Promise<'applied' | 'duplicate' | 'ignored'> {
  const body = input.body as {
    event?: unknown;
    payload?: { subscription?: { entity?: { id?: unknown } } };
  };
  const event = typeof body.event === 'string' ? body.event.slice(0, 64) : 'unknown';
  const subscriptionId = body.payload?.subscription?.entity?.id;
  const seen = await deps.pool.query('SELECT 1 FROM razorpay_events WHERE event_id = $1', [
    input.eventId,
  ]);
  if (seen.rows.length) return 'duplicate';
  let result: 'applied' | 'ignored' = 'ignored';
  if (typeof subscriptionId === 'string' && deps.razorpay) {
    const { rows } = await deps.pool.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM resolve_subscription($1)',
      [subscriptionId],
    );
    const tenantId = rows[0]?.tenant_id;
    if (tenantId) {
      const entity = await deps.razorpay.fetchSubscription(subscriptionId);
      await applySubscription(deps.db, tenantId, entity);
      result = 'applied';
    }
  }
  await deps.pool.query(
    `INSERT INTO razorpay_events (event_id, event, razorpay_subscription_id)
     VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING`,
    [input.eventId, event, typeof subscriptionId === 'string' ? subscriptionId : null],
  );
  return result;
}

/** Another paid plan from now on (Razorpay prorates). */
export async function changePlan(
  deps: BillingDependencies,
  tenantId: string,
  planId: string,
): Promise<void> {
  if (!deps.razorpay)
    throw new BillingError('billing_off', 'Billing is not set up on this server.');
  const allPlans = await listPlans(deps.db);
  const plan = allPlans.find((p) => p.id === planId && p.pricePaise > 0);
  if (!plan) throw new BillingError('no_such_plan', 'There is no such plan.');
  const current = await latestSubscription(deps.db, tenantId);
  if (!current || !['authenticated', 'active'].includes(current.status)) {
    throw new BillingError('no_subscription', 'There is no paid plan to switch from.');
  }
  if (current.planId === plan.id) return;
  const entity = await deps.razorpay.changePlan(
    current.razorpaySubscriptionId,
    await razorpayPlanOf(deps, plan),
  );
  await applySubscription(deps.db, tenantId, entity);
}

/** Cancels at the end of the month already paid for: everything works until then. */
export async function cancelAtCycleEnd(deps: BillingDependencies, tenantId: string): Promise<void> {
  if (!deps.razorpay)
    throw new BillingError('billing_off', 'Billing is not set up on this server.');
  const current = await latestSubscription(deps.db, tenantId);
  if (!current || !['authenticated', 'active', 'pending'].includes(current.status)) {
    throw new BillingError('no_subscription', 'There is no paid plan to cancel.');
  }
  await withTenant(deps.db, tenantId, (tx) =>
    tx
      .update(subscriptions)
      .set({ cancelsAtCycleEnd: true })
      .where(eq(subscriptions.id, current.id)),
  );
  const entity = await deps.razorpay.cancel(current.razorpaySubscriptionId, true);
  await applySubscription(deps.db, tenantId, entity);
}
