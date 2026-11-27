import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  RazorpayError,
  type RazorpayClient,
  type RazorpaySubscription,
  type SubscriptionStatus,
} from './razorpay.js';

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
const DAY_MS = 86_400_000;

/** Razorpay may still charge it: paid for (or authorised), and not ended. */
const PAID: readonly string[] = ['authenticated', 'active', 'pending'];
/** Paid for once and not ended: what an account's plan follows before anything newer. */
const LIVE: readonly string[] = [...PAID, 'halted', 'paused'];
/** Not ended: it could still take money, an unpaid checkout included. */
const OPEN: readonly string[] = ['created', ...LIVE];
/** Cancelled before a new checkout: an older page, or a plan whose payment failed for good. */
const REPLACED: readonly string[] = ['created', 'halted', 'paused'];
/** Ended: nothing more can happen to it. */
const ENDED: readonly string[] = ['cancelled', 'completed', 'expired'];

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
  const before = (end: Date | null) => end !== null && now < end;
  switch (billing.billingState) {
    case 'comp':
      return of(plan);
    case 'active':
    case 'past_due':
      // Razorpay renews a plan (or gives up on it) around paidUntil, and says so. Long past it
      // with nothing heard, that news was lost: the plan stops, as after a failed payment.
      return billing.paidUntil && now.getTime() > billing.paidUntil.getTime() + GRACE_DAYS * DAY_MS
        ? none('payment_failed')
        : of(plan);
    case 'trialing':
      return now < billing.trialEndsAt ? of(trial) : none('trial_ended');
    case 'halted':
      return before(billing.graceUntil) ? of(plan) : none('payment_failed');
    case 'cancelled':
      // To the end of the month paid for, or of the grace a failed payment still had (a halted
      // plan cancelled to pay again, or by the owner).
      return before(billing.paidUntil) || before(billing.graceUntil) ? of(plan) : none('cancelled');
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

/** A plan Razorpay may still charge for: the owner switches plans instead of paying twice. */
function refuseIfPaid(current: SubscriptionView | null): void {
  if (current && PAID.includes(current.status)) {
    throw new BillingError(
      'already_subscribed',
      'This account already has a plan: switch plans instead.',
    );
  }
}

/**
 * "Choose a plan": a subscription on Razorpay, and its hosted page, where the owner pays.
 * Nothing changes here until Razorpay says it was paid. Also "Pay again" after a payment failed
 * for good (halted).
 */
export async function startCheckout(
  deps: BillingDependencies,
  tenantId: string,
  input: { planId: string; userId: string },
): Promise<{ url: string }> {
  const { razorpay } = deps;
  if (!razorpay) throw new BillingError('billing_off', 'Billing is not set up on this server.');
  const allPlans = await listPlans(deps.db);
  const plan = allPlans.find((p) => p.id === input.planId && p.pricePaise > 0);
  if (!plan) throw new BillingError('no_such_plan', 'There is no such plan.');
  const current = await currentSubscription(deps.db, tenantId);
  refuseIfPaid(current);
  // The same unfinished checkout, if it's recent: one page, not one per click.
  if (
    current?.status === 'created' &&
    current.planId === plan.id &&
    current.shortUrl &&
    Date.now() - current.createdAt.getTime() < 3_600_000
  ) {
    return { url: current.shortUrl };
  }
  // One checkout open per account: an older page can't be paid as well, nor a halted plan
  // revived beside the new one. If Razorpay can't cancel them, no new one is made.
  for (const old of await subscriptionsIn(deps.db, tenantId, REPLACED)) {
    await endSubscription({ db: deps.db, razorpay }, tenantId, old, (status) =>
      REPLACED.includes(status) ? 'now' : null,
    );
  }
  // One of them may have been paid meanwhile: that is the account's plan, then.
  refuseIfPaid(await currentSubscription(deps.db, tenantId));
  const razorpayPlanId = await razorpayPlanOf(deps, plan);
  const created = await razorpay.createSubscription({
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

const VIEW = {
  id: subscriptions.id,
  planId: subscriptions.planId,
  status: subscriptions.status,
  shortUrl: subscriptions.shortUrl,
  currentEnd: subscriptions.currentEnd,
  cancelsAtCycleEnd: subscriptions.cancelsAtCycleEnd,
  createdAt: subscriptions.createdAt,
  razorpaySubscriptionId: subscriptions.razorpaySubscriptionId,
};

/**
 * The subscription an account's plan follows: its newest live one (paid for once, not ended),
 * else simply its newest — an unfinished checkout, or the one that ended last. Not only the
 * newest: an older checkout paid after a newer one was opened is the account's plan.
 */
async function currentIn(tx: TenantTx): Promise<SubscriptionView | undefined> {
  const [row] = await tx
    .select(VIEW)
    .from(subscriptions)
    .orderBy(
      desc(inArray(subscriptions.status, [...LIVE])),
      desc(subscriptions.createdAt),
      desc(subscriptions.id),
    )
    .limit(1);
  return row;
}

export async function currentSubscription(
  db: Db,
  tenantId: string,
): Promise<SubscriptionView | null> {
  return (await withTenant(db, tenantId, currentIn)) ?? null;
}

/** The account's subscriptions in any of these states, oldest first. */
function subscriptionsIn(
  db: Db,
  tenantId: string,
  statuses: readonly string[],
): Promise<SubscriptionView[]> {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select(VIEW)
      .from(subscriptions)
      .where(inArray(subscriptions.status, [...statuses]))
      .orderBy(asc(subscriptions.createdAt), asc(subscriptions.id)),
  );
}

/** Whether the account has a subscription that hasn't ended, inside its RLS scope. */
export async function hasOpenSubscriptionIn(tx: TenantTx): Promise<boolean> {
  const [row] = await tx
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(inArray(subscriptions.status, [...OPEN]))
    .limit(1);
  return row !== undefined;
}

/**
 * Applies what Razorpay says a subscription is now. The account follows its current
 * subscription (currentIn); any other is recorded but changes nothing. `fetchedAt` is when
 * Razorpay was asked: two answers can cross on their way here, and one asked for before the
 * answer already recorded is older news, so it is dropped.
 */
export async function applySubscription(
  db: Db,
  tenantId: string,
  entity: RazorpaySubscription,
  fetchedAt: Date = new Date(),
): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM tenants FOR UPDATE`);
    const [ours] = await tx
      .select({ planId: plans.id })
      .from(plans)
      .where(eq(plans.razorpayPlanId, entity.plan_id));
    const [before] = await tx
      .select({ status: subscriptions.status })
      .from(subscriptions)
      .where(eq(subscriptions.razorpaySubscriptionId, entity.id));
    const [row] = await tx
      .update(subscriptions)
      .set({
        status: entity.status,
        ...(ours ? { planId: ours.planId } : {}),
        currentStart: at(entity.current_start),
        currentEnd: at(entity.current_end),
        paidCount: entity.paid_count,
        endedAt: at(entity.ended_at),
        syncedAt: fetchedAt,
      })
      .where(
        and(
          eq(subscriptions.razorpaySubscriptionId, entity.id),
          or(isNull(subscriptions.syncedAt), lte(subscriptions.syncedAt, fetchedAt)),
        ),
      )
      .returning({
        id: subscriptions.id,
        planId: subscriptions.planId,
        cancels: subscriptions.cancelsAtCycleEnd,
      });
    if (!row) return;
    const current = await currentIn(tx);
    if (current?.id !== row.id) return;
    // A checkout that ended unpaid (replaced by a newer one, or expired) leaves the account as
    // it was: a trial stays a trial.
    if (before?.status === 'created' && entity.paid_count === 0 && ENDED.includes(entity.status)) {
      return;
    }

    const now = fetchedAt;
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
        const [account] = await tx.select({ graceUntil: tenants.graceUntil }).from(tenants);
        change = {
          planId: row.planId,
          billingState: 'halted',
          graceUntil: account?.graceUntil ?? new Date(now.getTime() + GRACE_DAYS * DAY_MS),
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

type Ending = 'now' | 'cycle_end' | null;

/**
 * Ends one subscription at Razorpay by what Razorpay says it is now, not by what was last
 * heard: `when` picks, for that status, to cancel it now, at the end of the month already paid
 * for, or not at all. Whatever Razorpay answers is recorded. A cancellation is marked on the
 * subscription only once Razorpay has agreed to it.
 */
async function endSubscription(
  deps: { db: Db; razorpay: RazorpayClient },
  tenantId: string,
  sub: Pick<SubscriptionView, 'id' | 'razorpaySubscriptionId'>,
  when: (status: SubscriptionStatus) => Ending,
): Promise<void> {
  let fetchedAt = new Date();
  let entity = await deps.razorpay.fetchSubscription(sub.razorpaySubscriptionId);
  const ending = when(entity.status);
  if (ending) {
    fetchedAt = new Date();
    entity = await deps.razorpay.cancel(sub.razorpaySubscriptionId, ending === 'cycle_end');
    if (ending === 'cycle_end') {
      await withTenant(deps.db, tenantId, (tx) =>
        tx
          .update(subscriptions)
          .set({ cancelsAtCycleEnd: true })
          .where(eq(subscriptions.id, sub.id)),
      );
    }
  }
  await applySubscription(deps.db, tenantId, entity, fetchedAt);
}

/**
 * Applies what Razorpay says; once a subscription is paid for, the account's other unfinished
 * checkouts are cancelled, so a page left open in another tab can't be paid as well.
 */
async function applyAndTidy(
  deps: { db: Db; razorpay: RazorpayClient },
  tenantId: string,
  entity: RazorpaySubscription,
  fetchedAt: Date,
): Promise<void> {
  await applySubscription(deps.db, tenantId, entity, fetchedAt);
  if (entity.status !== 'authenticated' && entity.status !== 'active') return;
  for (const other of await subscriptionsIn(deps.db, tenantId, ['created'])) {
    if (other.razorpaySubscriptionId === entity.id) continue;
    await endSubscription(deps, tenantId, other, (status) => (status === 'created' ? 'now' : null));
  }
}

/** "Check again": asks Razorpay about each of the account's subscriptions that hasn't ended. */
export async function syncSubscriptions(
  deps: BillingDependencies,
  tenantId: string,
): Promise<void> {
  const { razorpay } = deps;
  if (!razorpay) return;
  for (const sub of await subscriptionsIn(deps.db, tenantId, OPEN)) {
    const fetchedAt = new Date();
    const entity = await razorpay.fetchSubscription(sub.razorpaySubscriptionId);
    await applyAndTidy({ db: deps.db, razorpay }, tenantId, entity, fetchedAt);
  }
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
  const { razorpay } = deps;
  if (typeof subscriptionId === 'string' && razorpay) {
    const { rows } = await deps.pool.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM resolve_subscription($1)',
      [subscriptionId],
    );
    const tenantId = rows[0]?.tenant_id;
    if (tenantId) {
      const fetchedAt = new Date();
      const entity = await razorpay.fetchSubscription(subscriptionId);
      await applyAndTidy({ db: deps.db, razorpay }, tenantId, entity, fetchedAt);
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
  const current = await currentSubscription(deps.db, tenantId);
  if (!current || !['authenticated', 'active'].includes(current.status)) {
    throw new BillingError('no_subscription', 'There is no paid plan to switch from.');
  }
  if (current.planId === plan.id) return;
  const razorpayPlanId = await razorpayPlanOf(deps, plan);
  const fetchedAt = new Date();
  const entity = await deps.razorpay.changePlan(current.razorpaySubscriptionId, razorpayPlanId);
  await applySubscription(deps.db, tenantId, entity, fetchedAt);
}

/**
 * Cancels at the end of the month already paid for: everything works until then. A halted
 * plan has no paid month left to run to, so it ends now; the account keeps the grace it had.
 */
export async function cancelAtCycleEnd(deps: BillingDependencies, tenantId: string): Promise<void> {
  const { razorpay } = deps;
  if (!razorpay) throw new BillingError('billing_off', 'Billing is not set up on this server.');
  const current = await currentSubscription(deps.db, tenantId);
  if (!current || ![...PAID, 'halted'].includes(current.status)) {
    throw new BillingError('no_subscription', 'There is no paid plan to cancel.');
  }
  // Already set to end with its month: there is nothing more to ask Razorpay.
  if (current.cancelsAtCycleEnd && PAID.includes(current.status)) return;
  await endSubscription({ db: deps.db, razorpay }, tenantId, current, (status) =>
    PAID.includes(status) ? 'cycle_end' : status === 'halted' ? 'now' : null,
  );
}

/**
 * Before an account is set to be deleted (D-108): nothing may be charged for an account on its
 * way out. A paid plan is cancelled at the end of the month already paid for — the owner's own
 * "Cancel plan" — and an unfinished checkout or a halted plan now. Throws if Razorpay can't do
 * it: the account is then not set to close.
 */
export async function stopBillingBeforeClosing(
  deps: { db: Db; razorpay: RazorpayClient | null },
  tenantId: string,
): Promise<void> {
  const open = (await subscriptionsIn(deps.db, tenantId, OPEN)).filter(
    // Already set to end with its month: it will.
    (sub) => !(sub.cancelsAtCycleEnd && PAID.includes(sub.status)),
  );
  if (open.length === 0) return;
  const { razorpay } = deps;
  if (!razorpay) {
    throw new BillingError(
      'billing_off',
      "Billing is not set up on this server, so this account's plan can't be cancelled and the account can't be deleted.",
    );
  }
  try {
    for (const sub of open) {
      await endSubscription({ db: deps.db, razorpay }, tenantId, sub, (status) =>
        PAID.includes(status) ? 'cycle_end' : OPEN.includes(status) ? 'now' : null,
      );
    }
  } catch (err) {
    if (!(err instanceof RazorpayError)) throw err;
    throw new BillingError(
      'razorpay_failed',
      "Razorpay couldn't cancel this account's plan, so the account was not set to be deleted. Try again in a minute.",
    );
  }
}

/**
 * Before an account is deleted for good: whatever of its billing hasn't ended is cancelled at
 * Razorpay now — there is nothing left to run to. Throws if that can't be done (Razorpay is
 * down, or not set up here); the account then waits for the next run.
 */
export async function cancelOpenSubscriptions(
  deps: { db: Db; razorpay?: RazorpayClient | null },
  tenantId: string,
): Promise<void> {
  const open = await subscriptionsIn(deps.db, tenantId, OPEN);
  if (open.length === 0) return;
  const { razorpay } = deps;
  if (!razorpay) {
    throw new BillingError(
      'billing_off',
      'The account has a subscription that has not ended, and Razorpay is not set up here.',
    );
  }
  for (const sub of open) {
    await endSubscription({ db: deps.db, razorpay }, tenantId, sub, (status) =>
      OPEN.includes(status) ? 'now' : null,
    );
  }
}
