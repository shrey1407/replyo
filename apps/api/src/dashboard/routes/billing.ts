import {
  cachedPlans,
  cancelAtCycleEnd,
  changePlan,
  currentSubscription,
  entitlementsIn,
  recordAudit,
  startCheckout,
  syncSubscriptions,
  usageIn,
} from '@replyo/core';
import { withTenant } from '@replyo/db';
import { z } from 'zod';
import { member } from '../access.js';
import { Confirm } from '../confirm.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { readBody } from '../input.js';

/**
 * Plans and billing (Phase 6, D-110, D-111), Razorpay in test mode. Owners choose, switch and
 * cancel; owners and admins see where the account stands. Paying happens on Razorpay's own
 * page, and the account changes only when Razorpay's API says so — after its signed webhook
 * (index.ts) or "Check again" here.
 */

const PlanId = z.string().regex(/^[a-z]{1,20}$/);

export function billingRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;

  /** Where the account stands: its plan and state, what it uses, and what it could choose. */
  async function summary(tenantId: string) {
    const plans = await cachedPlans(db);
    const [standing, usage] = await withTenant(db, tenantId, async (tx) => [
      await entitlementsIn(tx, plans),
      await usageIn(tx),
    ]);
    const subscription = await currentSubscription(db, tenantId);
    return {
      // Razorpay is set up on this server; without it, only trials and given plans.
      ready: ctx.billing.razorpay !== null,
      state: standing.billing.billingState,
      lapsed: standing.lapsed,
      plan: {
        id: standing.plan.id,
        name: standing.plan.name,
        pricePaise: standing.plan.pricePaise,
      },
      trialEndsAt: standing.billing.trialEndsAt,
      paidUntil: standing.billing.paidUntil,
      graceUntil: standing.billing.graceUntil,
      limits: standing.limits,
      usage,
      subscription: subscription && {
        planId: subscription.planId,
        status: subscription.status,
        currentEnd: subscription.currentEnd,
        cancelsAtCycleEnd: subscription.cancelsAtCycleEnd,
        // Only an unfinished checkout's page: the owner may want to go back to it.
        payUrl: subscription.status === 'created' ? subscription.shortUrl : null,
      },
      plans: plans
        .filter((p) => p.pricePaise > 0)
        .map((p) => ({
          id: p.id,
          name: p.name,
          pricePaise: p.pricePaise,
          limits: { bots: p.botsMax, aiReplies: p.aiRepliesMax, members: p.membersMax },
        })),
    };
  }

  return [
    {
      method: 'get',
      path: '/api/billing',
      access: 'account:read',
      async handler(_req, res) {
        res.json(await summary(member(res).tenantId));
      },
    },
    {
      method: 'post',
      path: '/api/billing/checkout',
      access: 'account:own',
      body: 'json',
      limit: { bucket: 'billing-checkout', by: 'user', rule: { max: 20, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const { planId } = readBody(req, z.object({ planId: PlanId }).strict());
        // Paying is the owner's own act on Razorpay's page: no password needed to get there.
        const { url } = await startCheckout(ctx.billing, tenantId, { planId, userId: user.id });
        res.json({ url });
      },
    },
    {
      method: 'post',
      path: '/api/billing/sync',
      access: 'account:own',
      limit: { bucket: 'billing-sync', by: 'user', rule: { max: 30, windowSeconds: 600 } },
      async handler(_req, res) {
        const { tenantId } = member(res);
        await syncSubscriptions(ctx.billing, tenantId);
        res.json(await summary(tenantId));
      },
    },
    {
      method: 'post',
      path: '/api/billing/change',
      access: 'account:own',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const input = readBody(req, z.object({ planId: PlanId, confirm: Confirm }).strict());
        await ctx.confirm(req, user, input.confirm);
        await changePlan(ctx.billing, tenantId, input.planId);
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'billing.plan_changed',
          targetType: 'account',
          targetId: tenantId,
          details: { planId: input.planId },
        });
        res.json(await summary(tenantId));
      },
    },
    {
      method: 'post',
      path: '/api/billing/cancel',
      access: 'account:own',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const { confirm } = readBody(req, z.object({ confirm: Confirm }).strict());
        await ctx.confirm(req, user, confirm);
        await cancelAtCycleEnd(ctx.billing, tenantId);
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'billing.cancelled',
          targetType: 'account',
          targetId: tenantId,
        });
        res.json(await summary(tenantId));
      },
    },
  ];
}
