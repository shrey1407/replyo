import { createHmac, randomBytes } from 'node:crypto';
import type { Logger } from '@replyo/observability';
import express, { Router, type Request, type Response } from 'express';

/**
 * A fake Razorpay (Phase 6, D-110), for development and CI: the Subscriptions API Replyo uses,
 * in Razorpay's shapes (docs read 25 Nov 2026), and its hosted payment page. The page has two
 * buttons — the test card that pays, and one that fails — and then sends the webhooks
 * Razorpay would, signed with the webhook secret, to the address it was given. Control
 * endpoints charge a renewal, fail one (retries, then "halted"), and show what Replyo called.
 *
 *   POST  /razorpay/v1/plans                       create a plan
 *   POST  /razorpay/v1/subscriptions               create a subscription (status "created")
 *   GET   /razorpay/v1/subscriptions/:id           fetch one
 *   PATCH /razorpay/v1/subscriptions/:id           change its plan (schedule_change_at=now)
 *   POST  /razorpay/v1/subscriptions/:id/cancel    cancel (now, or at the end of the cycle)
 *   GET   /razorpay/checkout/:id                   the hosted page the customer pays on
 */

const MONTH_S = 30 * 86_400;

interface FakePlan {
  id: string;
  entity: 'plan';
  period: 'monthly';
  interval: number;
  item: { name: string; amount: number; currency: string };
  notes: Record<string, string>;
  created_at: number;
}

export interface FakeSubscription {
  id: string;
  entity: 'subscription';
  plan_id: string;
  status:
    | 'created'
    | 'authenticated'
    | 'active'
    | 'pending'
    | 'halted'
    | 'cancelled'
    | 'completed'
    | 'expired';
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  quantity: number;
  notes: Record<string, string>;
  charge_at: number | null;
  total_count: number;
  paid_count: number;
  remaining_count: number;
  customer_notify: boolean;
  created_at: number;
  short_url: string;
  has_scheduled_changes: boolean;
  /** Fake only: set when cancelled at the end of the cycle. */
  cancel_at_cycle_end?: boolean;
}

export interface RazorpayWebhookTarget {
  url: string;
  secret: string;
}

const now = () => Math.floor(Date.now() / 1000);
const id = (prefix: string) => `${prefix}_${randomBytes(7).toString('base64url')}`;

export class FakeRazorpay {
  readonly plans = new Map<string, FakePlan>();
  readonly subscriptions = new Map<string, FakeSubscription>();
  readonly calls: { method: string; path: string }[] = [];
  /** Webhooks sent, in order, with whether the receiver said 2xx. */
  readonly delivered: { event: string; eventId: string; status: number }[] = [];
  /** The fake's own test-mode key: Replyo's config accepts only rzp_test_ keys. */
  keyId = 'rzp_test_FakeKey00000001';
  keySecret = 'fake-key-secret-for-local-only';
  webhook?: RazorpayWebhookTarget;
  /** Where the hosted page lives, for short_url. */
  publicBaseUrl = 'http://localhost:4010';

  constructor(private readonly logger?: Logger) {}

  authorized(req: Request): boolean {
    const header = req.get('authorization') ?? '';
    const expected = `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`;
    return header === expected;
  }

  createPlan(body: {
    period?: string;
    interval?: number;
    item?: FakePlan['item'];
    notes?: Record<string, string>;
  }) {
    const plan: FakePlan = {
      id: id('plan'),
      entity: 'plan',
      period: 'monthly',
      interval: body.interval ?? 1,
      item: body.item ?? { name: 'Plan', amount: 0, currency: 'INR' },
      notes: body.notes ?? {},
      created_at: now(),
    };
    this.plans.set(plan.id, plan);
    return plan;
  }

  createSubscription(body: {
    plan_id?: string;
    total_count?: number;
    notes?: Record<string, string>;
    customer_notify?: boolean | number;
  }) {
    const subscription: FakeSubscription = {
      id: id('sub'),
      entity: 'subscription',
      plan_id: String(body.plan_id),
      status: 'created',
      current_start: null,
      current_end: null,
      ended_at: null,
      quantity: 1,
      notes: body.notes ?? {},
      charge_at: null,
      total_count: body.total_count ?? 12,
      paid_count: 0,
      remaining_count: body.total_count ?? 12,
      customer_notify: Boolean(body.customer_notify ?? true),
      created_at: now(),
      short_url: '',
      has_scheduled_changes: false,
    };
    subscription.short_url = `${this.publicBaseUrl}/razorpay/checkout/${subscription.id}`;
    this.subscriptions.set(subscription.id, subscription);
    return subscription;
  }

  /** The customer pays on the hosted page (or a renewal is charged). */
  async charge(subscriptionId: string): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) throw new Error('no such subscription');
    const first = sub.paid_count === 0;
    const start = sub.current_end ?? now();
    sub.current_start = start;
    sub.current_end = start + MONTH_S;
    sub.charge_at = sub.current_end;
    sub.paid_count += 1;
    sub.remaining_count = Math.max(0, sub.total_count - sub.paid_count);
    sub.status = 'active';
    const payment = this.payment(sub, 'captured');
    if (first) await this.send('subscription.authenticated', sub);
    if (first) await this.send('subscription.activated', sub);
    await this.send('subscription.charged', sub, payment);
  }

  /** A charge fails: Razorpay retries ("pending"), and after the last retry gives up ("halted"). */
  async failCharge(subscriptionId: string, final = false): Promise<void> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) throw new Error('no such subscription');
    const payment = this.payment(sub, 'failed');
    await this.send('payment.failed', sub, payment);
    sub.status = final ? 'halted' : 'pending';
    await this.send(final ? 'subscription.halted' : 'subscription.pending', sub);
  }

  async cancel(subscriptionId: string, atCycleEnd: boolean): Promise<FakeSubscription> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) throw new Error('no such subscription');
    if (atCycleEnd && sub.status === 'active') {
      sub.cancel_at_cycle_end = true;
      sub.has_scheduled_changes = true;
    } else {
      sub.status = 'cancelled';
      sub.ended_at = now();
      await this.send('subscription.cancelled', sub);
    }
    return sub;
  }

  async changePlan(subscriptionId: string, planId: string): Promise<FakeSubscription> {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) throw new Error('no such subscription');
    sub.plan_id = planId;
    await this.send('subscription.updated', sub);
    return sub;
  }

  private payment(sub: FakeSubscription, status: 'captured' | 'failed') {
    const plan = this.plans.get(sub.plan_id);
    return {
      id: id('pay'),
      entity: 'payment',
      amount: plan?.item.amount ?? 0,
      currency: 'INR',
      status,
      method: 'card',
      // What a real payment carries about the payer: Replyo must not keep it.
      email: 'payer@example.com',
      contact: '+919999999999',
      card: { last4: '1111', network: 'Visa' },
      created_at: now(),
    };
  }

  /** A webhook as Razorpay sends one: the raw body signed with HMAC-SHA256. */
  async send(event: string, sub: FakeSubscription, payment?: Record<string, unknown>) {
    if (!this.webhook) return;
    const eventId = id('evt');
    const body = JSON.stringify({
      entity: 'event',
      account_id: 'acc_fake',
      event,
      contains: payment ? ['subscription', 'payment'] : ['subscription'],
      payload: {
        subscription: { entity: { ...sub } },
        ...(payment ? { payment: { entity: payment } } : {}),
      },
      created_at: now(),
    });
    const signature = createHmac('sha256', this.webhook.secret).update(body).digest('hex');
    let status = 0;
    try {
      const res = await fetch(this.webhook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': signature,
          'x-razorpay-event-id': eventId,
        },
        body,
      });
      status = res.status;
    } catch (err) {
      this.logger?.warn({ err }, 'fake razorpay webhook failed');
    }
    this.delivered.push({ event, eventId, status });
  }
}

const CHECKOUT_PAGE = (sub: FakeSubscription, plan: FakePlan | undefined) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fake Razorpay checkout</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;line-height:1.5;padding:0 1rem">
<p style="color:#6b7280">Fake Razorpay · test mode · no real money</p>
<h1>${plan ? plan.item.name.replace(/[<>&"]/g, '') : 'Subscription'}</h1>
<p>₹${((plan?.item.amount ?? 0) / 100).toFixed(2)} a month</p>
<form method="post" action="/razorpay/checkout/${sub.id}/pay"><button name="result" value="success" style="font-size:1rem;padding:.6rem 1rem">Pay with test card 4111 1111 1111 1111</button></form>
<form method="post" action="/razorpay/checkout/${sub.id}/pay" style="margin-top:.75rem"><button name="result" value="failure" style="font-size:1rem;padding:.6rem 1rem">Use a card that fails</button></form>
</body></html>`;

export function razorpayFakeRouter(fake: FakeRazorpay): Router {
  const router = Router();
  const json = express.json();
  const auth = (req: Request, res: Response, next: () => void) => {
    fake.calls.push({ method: req.method, path: req.path });
    if (!fake.authorized(req)) {
      res.status(401).json({
        error: { code: 'BAD_REQUEST_ERROR', description: 'The api key provided is invalid' },
      });
      return;
    }
    next();
  };
  const notFound = (res: Response) =>
    res.status(400).json({
      error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' },
    });

  router.post('/razorpay/v1/plans', auth, json, (req, res) => {
    res.json(fake.createPlan(req.body as Parameters<FakeRazorpay['createPlan']>[0]));
  });
  router.post('/razorpay/v1/subscriptions', auth, json, (req, res) => {
    const body = req.body as Parameters<FakeRazorpay['createSubscription']>[0];
    if (!body.plan_id || !fake.plans.has(body.plan_id)) return notFound(res);
    res.json(fake.createSubscription(body));
  });
  router.get('/razorpay/v1/subscriptions/:id', auth, (req, res) => {
    const sub = fake.subscriptions.get(String(req.params.id));
    if (!sub) return notFound(res);
    res.json(sub);
  });
  router.patch('/razorpay/v1/subscriptions/:id', auth, json, async (req, res) => {
    const { plan_id: planId } = req.body as { plan_id?: string };
    const sub = fake.subscriptions.get(String(req.params.id));
    if (!sub || !planId || !fake.plans.has(planId)) return notFound(res);
    res.json(await fake.changePlan(sub.id, planId));
  });
  router.post('/razorpay/v1/subscriptions/:id/cancel', auth, json, async (req, res) => {
    const sub = fake.subscriptions.get(String(req.params.id));
    if (!sub) return notFound(res);
    const { cancel_at_cycle_end: atEnd } = (req.body ?? {}) as {
      cancel_at_cycle_end?: number | boolean;
    };
    res.json(await fake.cancel(sub.id, Boolean(atEnd)));
  });

  // The hosted page: what the customer sees after "Choose a plan".
  router.get('/razorpay/checkout/:id', (req, res) => {
    const sub = fake.subscriptions.get(String(req.params.id));
    if (!sub) return res.status(404).type('text').send('No such subscription.');
    res.type('html').send(CHECKOUT_PAGE(sub, fake.plans.get(sub.plan_id)));
  });
  router.post(
    '/razorpay/checkout/:id/pay',
    express.urlencoded({ extended: false }),
    async (req, res) => {
      const sub = fake.subscriptions.get(String(req.params.id));
      if (!sub) return res.status(404).type('text').send('No such subscription.');
      const failed = (req.body as { result?: string }).result === 'failure';
      if (failed) await fake.failCharge(sub.id, true);
      else await fake.charge(sub.id);
      res
        .type('html')
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake Razorpay</title></head><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto"><h1>${failed ? 'Payment failed' : 'Payment successful'}</h1><p>You can close this page and go back to Replyo.</p></body></html>`,
        );
    },
  );

  // Control: play Razorpay's side.
  router.post('/_control/razorpay/webhook', json, (req, res) => {
    fake.webhook = req.body as RazorpayWebhookTarget;
    res.json({ ok: true });
  });
  router.post('/_control/razorpay/subscriptions/:id/charge', async (req, res) => {
    await fake.charge(String(req.params.id));
    res.json(fake.subscriptions.get(String(req.params.id)));
  });
  router.post('/_control/razorpay/subscriptions/:id/fail', json, async (req, res) => {
    await fake.failCharge(String(req.params.id), Boolean((req.body as { final?: boolean }).final));
    res.json(fake.subscriptions.get(String(req.params.id)));
  });
  router.get('/_control/razorpay/delivered', (_req, res) => {
    res.json(fake.delivered);
  });
  return router;
}
