/**
 * Plans and billing through the dashboard's API, against the fake Razorpay (Phase 6, D-110,
 * D-111): a trial, a checkout on Razorpay's own page, signed webhooks after which Razorpay's API
 * is asked what is true, plan limits, failed payments with grace, switching and cancelling.
 * Maps to EC-M100 – EC-M107 and T-112.
 */
import { createHmac } from 'node:crypto';
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RAZORPAY_WEBHOOK_SECRET,
  startDashboard,
  type DashboardHarness,
  type TestMember,
} from './harness.js';

let h: DashboardHarness;
beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

interface Billing {
  ready: boolean;
  state: string;
  lapsed: string | null;
  plan: { id: string; name: string };
  trialEndsAt: string;
  paidUntil: string | null;
  graceUntil: string | null;
  limits: { bots: number; aiReplies: number; members: number };
  usage: { bots: number; aiReplies: number; members: number };
  subscription: { status: string; planId: string; cancelsAtCycleEnd: boolean } | null;
  plans: { id: string; pricePaise: number }[];
}

const billing = async (member: TestMember) =>
  (await member.client.get<Billing>('/api/billing')).body;
const days = (iso: string | null) =>
  Math.round((new Date(iso!).getTime() - Date.now()) / 86_400_000);

/** The Razorpay subscription behind a checkout page's address. */
const subscriptionOf = (url: string) =>
  /\/razorpay\/checkout\/(sub_[A-Za-z0-9_-]+)$/.exec(url)![1]!;
const atRazorpay = (id: string) => h.telegram.razorpay.subscriptions.get(id);

/** An owner whose account is on a paid plan, paid on the fake's page. */
async function paying(planId = 'starter') {
  const shop = await h.newAccount(`Paying ${h.unique()}`);
  const owner = await h.member(shop, 'owner');
  const checkout = await owner.client.post<{ url: string }>('/api/billing/checkout', { planId });
  const subscriptionId = subscriptionOf(checkout.body.url);
  await h.telegram.razorpay.charge(subscriptionId);
  return { shop, owner, subscriptionId };
}

/** Sends a webhook as Razorpay would, signed (or not) with the secret. */
async function webhook(body: object, options: { eventId: string; secret?: string }) {
  const raw = JSON.stringify(body);
  return fetch(`${h.baseUrl}/webhooks/razorpay`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-event-id': options.eventId,
      'x-razorpay-signature': createHmac('sha256', options.secret ?? RAZORPAY_WEBHOOK_SECRET)
        .update(raw)
        .digest('hex'),
    },
    body: raw,
  });
}

describe('the free trial', () => {
  it('starts with every new account: 14 days, with room to try things', async () => {
    const shop = await h.newAccount('Trial Shop');
    const owner = await h.member(shop, 'owner');
    const now = await billing(owner);
    expect(now).toMatchObject({
      ready: true,
      state: 'trialing',
      lapsed: null,
      plan: { id: 'trial', name: 'Free trial' },
      limits: { bots: 10, aiReplies: 500, members: 10 },
      usage: { bots: 0, aiReplies: 0, members: 1 },
      subscription: null,
    });
    expect(days(now.trialEndsAt)).toBe(14);
    expect(now.plans.map((p) => [p.id, p.pricePaise])).toEqual([
      ['starter', 49900],
      ['growth', 149900],
    ]);
  });
});

describe('choosing a plan', () => {
  it("pays on Razorpay's page; the account changes only on Razorpay's own word", async () => {
    const shop = await h.newAccount('Checkout Shop');
    const owner = await h.member(shop, 'owner');
    const admin = await h.member(shop, 'admin');
    expect((await admin.client.post('/api/billing/checkout', { planId: 'starter' })).status).toBe(
      403,
    );
    expect((await admin.client.get('/api/billing')).status).toBe(200);
    expect((await owner.client.post('/api/billing/checkout', { planId: 'trial' })).body.error).toBe(
      'no_such_plan',
    );

    const checkout = await owner.client.post<{ url: string }>('/api/billing/checkout', {
      planId: 'starter',
    });
    expect(checkout.body.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/razorpay\/checkout\/sub_/);
    // Asking twice gives the same page, not a second subscription.
    const again = await owner.client.post<{ url: string }>('/api/billing/checkout', {
      planId: 'starter',
    });
    expect(again.body.url).toBe(checkout.body.url);
    // Not paid yet: "Check again" asks Razorpay, which says so.
    const unpaid = await owner.client.post<Billing>('/api/billing/sync');
    expect(unpaid.body).toMatchObject({ state: 'trialing', subscription: { status: 'created' } });

    const subscriptionId = /\/(sub_[A-Za-z0-9_-]+)$/.exec(checkout.body.url)![1]!;
    await h.telegram.razorpay.charge(subscriptionId);
    await expect.poll(async () => (await billing(owner)).state).toBe('active');
    const now = await billing(owner);
    expect(now).toMatchObject({
      plan: { id: 'starter' },
      limits: { bots: 3, aiReplies: 2000, members: 3 },
      subscription: { status: 'active', planId: 'starter' },
    });
    expect(days(now.paidUntil)).toBe(30);
    // Every webhook was answered 2xx, and each made Replyo ask Razorpay's API.
    const delivered = h.telegram.razorpay.delivered.filter((d) => d.status !== 0);
    expect(delivered.map((d) => d.status).every((s) => s === 200)).toBe(true);
    expect(
      h.telegram.razorpay.calls.filter(
        (c) => c.path === `/razorpay/v1/subscriptions/${subscriptionId}`,
      ).length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      (await owner.client.post('/api/billing/checkout', { planId: 'growth' })).body.error,
    ).toBe('already_subscribed');
  });
});

describe('one checkout at a time', () => {
  it('a new checkout cancels the unfinished one first: its page can no longer be paid', async () => {
    const shop = await h.newAccount('Two Tabs Shop');
    const owner = await h.member(shop, 'owner');
    const first = await owner.client.post<{ url: string }>('/api/billing/checkout', {
      planId: 'starter',
    });
    const second = await owner.client.post<{ url: string }>('/api/billing/checkout', {
      planId: 'growth',
    });
    expect(second.body.url).not.toBe(first.body.url);
    expect(atRazorpay(subscriptionOf(first.body.url))?.status).toBe('cancelled');
    expect((await billing(owner)).subscription).toMatchObject({
      planId: 'growth',
      status: 'created',
    });
  });

  it('an older page paid after a newer one was opened is the plan; the newer is cancelled', async () => {
    const shop = await h.newAccount('Old Tab Shop');
    const owner = await h.member(shop, 'owner');
    const older = await owner.client.post<{ url: string }>('/api/billing/checkout', {
      planId: 'starter',
    });
    // A second page, as two checkouts at the same moment (or from before one at a time) left.
    const newer = h.telegram.razorpay.createSubscription({ plan_id: 'plan_other', notes: {} });
    await withTenant(h.db, shop, (tx) =>
      tx.insert(schema.subscriptions).values({
        tenantId: shop,
        planId: 'growth',
        razorpaySubscriptionId: newer.id,
        status: 'created',
        shortUrl: newer.short_url,
      }),
    );
    await h.telegram.razorpay.charge(subscriptionOf(older.body.url));
    await expect.poll(async () => (await billing(owner)).state).toBe('active');
    expect(await billing(owner)).toMatchObject({
      plan: { id: 'starter' },
      subscription: { planId: 'starter', status: 'active' },
    });
    await expect.poll(() => atRazorpay(newer.id)?.status).toBe('cancelled');
    // And it is the one the owner can cancel.
    const cancelled = await owner.client.post<Billing>('/api/billing/cancel', {
      confirm: { password: owner.password },
    });
    expect(cancelled.body.subscription).toMatchObject({
      planId: 'starter',
      cancelsAtCycleEnd: true,
    });
  });
});

describe("Razorpay's webhooks", () => {
  it('are refused unsigned or forged, and acted on once per event', async () => {
    const { owner, subscriptionId } = await paying();
    const body = {
      event: 'subscription.charged',
      payload: { subscription: { entity: { id: subscriptionId } } },
    };
    const forged = await webhook(body, { eventId: 'evt_forged1', secret: 'not-the-secret-at-all' });
    expect(forged.status).toBe(401);
    const unsigned = await fetch(`${h.baseUrl}/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-event-id': 'evt_unsigned1' },
      body: JSON.stringify(body),
    });
    expect(unsigned.status).toBe(401);

    const calls = () => h.telegram.razorpay.calls.length;
    const before = calls();
    expect((await webhook(body, { eventId: 'evt_once_only' })).status).toBe(200);
    expect(calls()).toBe(before + 1);
    // The same event again: answered, but nothing is done twice.
    expect((await webhook(body, { eventId: 'evt_once_only' })).status).toBe(200);
    expect(calls()).toBe(before + 1);
    // A subscription that isn't ours: answered, ignored.
    const stranger = await webhook(
      {
        event: 'subscription.charged',
        payload: { subscription: { entity: { id: 'sub_NotOurs123' } } },
      },
      { eventId: 'evt_stranger' },
    );
    expect(stranger.status).toBe(200);
    expect((await billing(owner)).state).toBe('active');
    // Nothing of the payer is kept: no payload, only the event's name and IDs.
    const { rows } = await h.pool.query<Record<string, unknown>>(
      "SELECT * FROM razorpay_events WHERE event_id = 'evt_once_only'",
    );
    expect(Object.keys(rows[0]!).sort()).toEqual([
      'event',
      'event_id',
      'razorpay_subscription_id',
      'received_at',
    ]);
  });
});

describe('plan limits (D-111)', () => {
  it('stop a fourth bot and a fourth person on Starter, with words that say what to do', async () => {
    const { owner } = await paying('starter');
    for (const name of ['One', 'Two', 'Three']) {
      expect((await owner.client.post('/api/bots', { name, template: 'qa' })).status).toBe(201);
    }
    const fourth = await owner.client.post('/api/bots', { name: 'Four', template: 'qa' });
    expect(fourth.status).toBe(402);
    expect(fourth.body).toMatchObject({ error: 'plan_limit' });
    expect(String(fourth.body.message)).toMatch(/Starter plan has 3 bots/);

    for (const n of [1, 2]) {
      const invited = await owner.client.post('/api/team/invitations', {
        email: `helper-${n}-${h.unique()}@example.com`,
        role: 'agent',
      });
      expect(invited.status).toBe(201);
    }
    const crowded = await owner.client.post('/api/team/invitations', {
      email: `one-too-many-${h.unique()}@example.com`,
      role: 'agent',
    });
    expect(crowded.status).toBe(402);
    expect(String(crowded.body.message)).toMatch(/room for 3 people, counting invitations/);
  });
});

describe('failed payments', () => {
  it('keep working while Razorpay retries, give 7 days once it gives up, then stop', async () => {
    const { shop, owner, subscriptionId } = await paying('starter');
    await h.telegram.razorpay.failCharge(subscriptionId, false);
    await expect.poll(async () => (await billing(owner)).state).toBe('past_due');
    expect((await billing(owner)).limits.bots).toBe(3);

    await h.telegram.razorpay.failCharge(subscriptionId, true);
    await expect.poll(async () => (await billing(owner)).state).toBe('halted');
    const halted = await billing(owner);
    expect(days(halted.graceUntil)).toBe(7);
    expect(halted.lapsed).toBeNull();

    // A week later (the clock moved by hand): nothing more may be added, the bots are quiet.
    await withTenant(h.db, shop, (tx) =>
      tx
        .update(schema.tenants)
        .set({ graceUntil: new Date(Date.now() - 60_000) })
        .where(eq(schema.tenants.id, shop)),
    );
    const lapsed = await billing(owner);
    expect(lapsed).toMatchObject({ lapsed: 'payment_failed', limits: { bots: 0, aiReplies: 0 } });
    const blocked = await owner.client.post('/api/bots', { name: 'Late', template: 'qa' });
    expect(blocked.status).toBe(402);
    expect(String(blocked.body.message)).toMatch(/no paid plan right now/);
  });
});

describe('after a payment fails for good', () => {
  it('the owner can pay again: the halted plan is cancelled, the grace kept meanwhile', async () => {
    const { owner, subscriptionId } = await paying('starter');
    await h.telegram.razorpay.failCharge(subscriptionId, true);
    await expect.poll(async () => (await billing(owner)).state).toBe('halted');

    const again = await owner.client.post<{ url: string }>('/api/billing/checkout', {
      planId: 'starter',
    });
    expect(again.status).toBe(200);
    expect(atRazorpay(subscriptionId)?.status).toBe('cancelled');
    // Until the new page is paid, the account works for what is left of its 7 days.
    const meanwhile = await billing(owner);
    expect(meanwhile).toMatchObject({
      lapsed: null,
      limits: { bots: 3 },
      subscription: { status: 'created' },
    });
    expect(days(meanwhile.graceUntil)).toBe(7);

    await h.telegram.razorpay.charge(subscriptionOf(again.body.url));
    await expect.poll(async () => (await billing(owner)).state).toBe('active');
    expect((await billing(owner)).graceUntil).toBeNull();
  });

  it('or cancel it: it ends now, and the bots stop when the grace runs out', async () => {
    const { owner, subscriptionId } = await paying('starter');
    await h.telegram.razorpay.failCharge(subscriptionId, true);
    await expect.poll(async () => (await billing(owner)).state).toBe('halted');
    const cancelled = await owner.client.post<Billing>('/api/billing/cancel', {
      confirm: { password: owner.password },
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({ state: 'cancelled', lapsed: null });
    expect(atRazorpay(subscriptionId)?.status).toBe('cancelled');
  });
});

describe('switching and cancelling', () => {
  it("ask the owner to confirm it's them; a cancelled plan runs to the end of its month", async () => {
    const { owner } = await paying('starter');
    expect((await owner.client.post('/api/billing/change', { planId: 'growth' })).body.error).toBe(
      'invalid_input',
    );
    expect(
      (
        await owner.client.post('/api/billing/change', {
          planId: 'growth',
          confirm: { password: 'not the password' },
        })
      ).body.error,
    ).toBe('wrong_password');
    const switched = await owner.client.post<Billing>('/api/billing/change', {
      planId: 'growth',
      confirm: { password: owner.password },
    });
    expect(switched.status).toBe(200);
    expect(switched.body).toMatchObject({ plan: { id: 'growth' }, limits: { bots: 10 } });

    const cancelled = await owner.client.post<Billing>('/api/billing/cancel', {
      confirm: { password: owner.password },
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      state: 'cancelled',
      lapsed: null,
      plan: { id: 'growth' },
      subscription: { cancelsAtCycleEnd: true },
    });
    const audit = await owner.client.get<{ entries: { action: string }[] }>('/api/audit');
    expect(audit.body.entries.map((e) => e.action)).toEqual(
      expect.arrayContaining(['billing.plan_changed', 'billing.cancelled']),
    );
  });
});
