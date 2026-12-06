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
 *
 * And, for bookings' advances (docs/BOOKINGS.md §12), a business's own account: payment links
 * and refunds, with the limits Razorpay's docs give (read 6 Dec 2026) — at least ₹1, a link
 * living at least 15 minutes and at most six months, one link per reference_id, at most 15
 * notes — and its webhooks, signed with that account's own webhook secret:
 *
 *   POST  /razorpay/v1/payment_links               create a link (status "created")
 *   GET   /razorpay/v1/payment_links/:id           fetch one (it expires by its expire_by)
 *   GET   /razorpay/v1/payment_links?reference_id= the account's links with that reference
 *   POST  /razorpay/v1/payment_links/:id/cancel    cancel one still waiting
 *   POST  /razorpay/v1/payments/:id/refund         refund (receipt + X-Refund-Idempotency)
 *   GET   /razorpay/v1/payments/:id/refunds        a payment's refunds
 *   GET   /razorpay/pay/:id                        the link's hosted page: "Pay with test card"
 *
 * Any well-formed test key (rzp_test_…) with a secret of 8 characters or more opens an account
 * the first time it is used, as signing up would; after that only its own secret works.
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

/** A business's own Razorpay account (bookings' advances): its keys and its webhook. */
export interface FakeRazorpayAccount {
  keyId: string;
  keySecret: string;
  webhook?: RazorpayWebhookTarget;
  /** The next this many refunds fail ("not enough balance"), to try retries. */
  failRefunds: number;
}

/** A payment on a link, as Razorpay lists it (captured ones only). */
export interface FakeLinkPayment {
  payment_id: string;
  plink_id: string;
  amount: number;
  method: 'card';
  status: 'captured';
  created_at: number;
  updated_at: number;
}

export interface FakePaymentLink {
  id: string;
  status: 'created' | 'partially_paid' | 'expired' | 'cancelled' | 'paid';
  amount: number;
  amount_paid: number;
  currency: string;
  accept_partial: boolean;
  description: string;
  reference_id: string | null;
  expire_by: number;
  expired_at: number;
  cancelled_at: number;
  notes: Record<string, string> | [];
  notify: { sms: boolean; email: boolean };
  reminder_enable: boolean;
  short_url: string;
  payments: FakeLinkPayment[] | null;
  user_id: string;
  upi_link: boolean;
  created_at: number;
  updated_at: number;
}

export interface FakeRefund {
  id: string;
  entity: 'refund';
  amount: number;
  currency: 'INR';
  payment_id: string;
  notes: Record<string, string>;
  receipt: string | null;
  status: 'processed';
  speed_requested: 'normal';
  speed_processed: 'normal';
  created_at: number;
}

const now = () => Math.floor(Date.now() / 1000);
const id = (prefix: string) => `${prefix}_${randomBytes(7).toString('base64url')}`;
/** Razorpay's own IDs are letters and digits: payment links and payments use those. */
const plainId = (prefix: string) =>
  `${prefix}_${randomBytes(12)
    .toString('base64')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 14)
    .padEnd(14, 'x')}`;

/** Razorpay's documented limits for payment links (docs read 6 Dec 2026). */
export const PAYMENT_LINK_RULES = {
  minAmountPaise: 100,
  minLifeSeconds: 15 * 60,
  maxLifeSeconds: 180 * 86_400,
  maxReferenceLength: 40,
  maxDescriptionLength: 2048,
  maxNotes: 15,
  maxNoteLength: 256,
} as const;

/** A "no" in Razorpay's own shape. */
export class FakeRazorpayRefusal extends Error {
  constructor(
    readonly status: number,
    readonly description: string,
  ) {
    super(description);
  }
}

const LINK_FIELDS = new Set([
  'amount',
  'currency',
  'accept_partial',
  'first_min_partial_amount',
  'description',
  'reference_id',
  'customer',
  'expire_by',
  'notify',
  'reminder_enable',
  'notes',
  'callback_url',
  'callback_method',
  'upi_link',
  'options',
]);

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
  /** Businesses' own accounts, by key id (bookings' advances). */
  readonly accounts = new Map<string, FakeRazorpayAccount>();
  /** A test key never seen before opens an account, as signing up would. */
  openAccountsOnFirstUse = true;
  readonly paymentLinks = new Map<string, FakePaymentLink & { account: string }>();
  /** Every payment made on a link: which account and link it belongs to. */
  readonly payments = new Map<
    string,
    { account: string; linkId: string; amount: number; refunded: number }
  >();
  readonly refunds = new Map<string, FakeRefund & { account: string }>();
  /** Refunds by idempotency key: a retry gets the same refund back. */
  private readonly refundKeys = new Map<string, { body: string; refund: FakeRefund }>();

  constructor(private readonly logger?: Logger) {}

  authorized(req: Request): boolean {
    const header = req.get('authorization') ?? '';
    const expected = `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`;
    return header === expected;
  }

  /** A business's account, registered by hand (a control call, or a test). */
  addAccount(keyId: string, keySecret: string): FakeRazorpayAccount {
    const account = { keyId, keySecret, failRefunds: 0 };
    this.accounts.set(keyId, account);
    return account;
  }

  /** The account a request's keys open, if any (opening a new one for a new test key). */
  accountOf(req: Request): FakeRazorpayAccount | undefined {
    const header = req.get('authorization') ?? '';
    if (!header.startsWith('Basic ')) return undefined;
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) return undefined;
    const keyId = decoded.slice(0, colon);
    const secret = decoded.slice(colon + 1);
    if (keyId === this.keyId) {
      return secret === this.keySecret
        ? (this.accounts.get(keyId) ?? this.addAccount(keyId, secret))
        : undefined;
    }
    const known = this.accounts.get(keyId);
    if (known) return known.keySecret === secret ? known : undefined;
    // Test mode only: a live key opens nothing here.
    if (!this.openAccountsOnFirstUse || !/^rzp_test_[A-Za-z0-9]{6,40}$/.test(keyId)) {
      return undefined;
    }
    return secret.length >= 8 ? this.addAccount(keyId, secret) : undefined;
  }

  /** A link as Razorpay would answer with it: expired once its time is up. */
  linkNow(linkId: string): (FakePaymentLink & { account: string }) | undefined {
    const link = this.paymentLinks.get(linkId);
    if (link && link.status === 'created' && link.expire_by && now() >= link.expire_by) {
      link.status = 'expired';
      link.expired_at = link.expire_by;
      link.updated_at = now();
    }
    return link;
  }

  createPaymentLink(account: FakeRazorpayAccount, body: Record<string, unknown>) {
    const extra = Object.keys(body).filter((key) => !LINK_FIELDS.has(key));
    if (extra.length > 0) throw new FakeRazorpayRefusal(400, 'extra fields sent.');
    const { amount } = body;
    if (amount === undefined || amount === null) {
      throw new FakeRazorpayRefusal(400, 'amount: cannot be blank.');
    }
    if (typeof amount !== 'number' || !Number.isInteger(amount)) {
      throw new FakeRazorpayRefusal(
        400,
        'amount, should be a whole number for e.g. 2234 to create a payment link for INR 22.34.',
      );
    }
    if (amount < PAYMENT_LINK_RULES.minAmountPaise) {
      throw new FakeRazorpayRefusal(400, 'amount: amount should be minimum 100 for INR.');
    }
    const currency = (body.currency as string | undefined) ?? 'INR';
    if (currency !== 'INR') {
      throw new FakeRazorpayRefusal(400, 'currency: the fake takes INR only.');
    }
    const reference = typeof body.reference_id === 'string' ? body.reference_id : null;
    if (reference && reference.length > PAYMENT_LINK_RULES.maxReferenceLength) {
      throw new FakeRazorpayRefusal(400, 'reference_id: the length must be no more than 40.');
    }
    if (
      reference &&
      [...this.paymentLinks.values()].some(
        (l) => l.account === account.keyId && l.reference_id === reference,
      )
    ) {
      throw new FakeRazorpayRefusal(
        400,
        'payment link creation with reference ID already attempted',
      );
    }
    const created = now();
    let expireBy = created + PAYMENT_LINK_RULES.maxLifeSeconds;
    if (body.expire_by !== undefined) {
      if (typeof body.expire_by !== 'number' || !Number.isInteger(body.expire_by)) {
        throw new FakeRazorpayRefusal(
          400,
          'incorrect JSON object received - faulty key: expire_by',
        );
      }
      if (body.expire_by < created + PAYMENT_LINK_RULES.minLifeSeconds) {
        throw new FakeRazorpayRefusal(400, 'timestamp must be atleast 15 minutes in future');
      }
      if (body.expire_by > created + PAYMENT_LINK_RULES.maxLifeSeconds) {
        throw new FakeRazorpayRefusal(
          400,
          'expire_by: the expiry cannot be more than 6 months from the date of creation',
        );
      }
      expireBy = body.expire_by;
    }
    const description = typeof body.description === 'string' ? body.description : '';
    if (description.length > PAYMENT_LINK_RULES.maxDescriptionLength) {
      throw new FakeRazorpayRefusal(400, 'description: the length must be no more than 2048.');
    }
    const notes = (body.notes ?? {}) as Record<string, unknown>;
    const noteValues = Object.values(notes);
    if (noteValues.length > PAYMENT_LINK_RULES.maxNotes) {
      throw new FakeRazorpayRefusal(400, 'notes: at most 15 key-value pairs.');
    }
    if (noteValues.some((v) => String(v).length > PAYMENT_LINK_RULES.maxNoteLength)) {
      throw new FakeRazorpayRefusal(400, 'value: the length must not be greater than 255.');
    }
    const linkId = plainId('plink');
    const notify = (body.notify ?? {}) as { sms?: boolean; email?: boolean };
    const link: FakePaymentLink & { account: string } = {
      id: linkId,
      status: 'created',
      amount,
      amount_paid: 0,
      currency,
      accept_partial: Boolean(body.accept_partial),
      description,
      reference_id: reference,
      expire_by: expireBy,
      expired_at: 0,
      cancelled_at: 0,
      notes:
        noteValues.length > 0
          ? Object.fromEntries(Object.entries(notes).map(([k, v]) => [k, String(v)]))
          : [],
      notify: { sms: notify.sms ?? true, email: notify.email ?? true },
      reminder_enable: Boolean(body.reminder_enable),
      short_url: `${this.publicBaseUrl}/razorpay/pay/${linkId}`,
      payments: null,
      user_id: '',
      upi_link: false,
      created_at: created,
      updated_at: created,
      account: account.keyId,
    };
    this.paymentLinks.set(linkId, link);
    return link;
  }

  /**
   * The customer pays a link with the test card (the hosted page, or a test). `late`: a payment
   * that was on its way when the link ran out or was cancelled still lands, as can happen at a
   * real bank. A link already paid takes another only as a test asks ("two tabs").
   */
  async payLink(
    linkId: string,
    options: { late?: boolean; again?: boolean } = {},
  ): Promise<FakeLinkPayment> {
    const link = this.linkNow(linkId);
    if (!link) throw new FakeRazorpayRefusal(400, 'The id provided does not exist');
    const payable =
      link.status === 'created' ||
      (options.late && (link.status === 'expired' || link.status === 'cancelled')) ||
      (options.again && link.status === 'paid');
    if (!payable) throw new FakeRazorpayRefusal(400, `This payment link is ${link.status}.`);
    const at = now();
    const payment: FakeLinkPayment = {
      payment_id: plainId('pay'),
      plink_id: link.id,
      amount: link.amount,
      method: 'card',
      status: 'captured',
      created_at: at,
      updated_at: at,
    };
    link.payments = [...(link.payments ?? []), payment];
    link.amount_paid += payment.amount;
    link.status = 'paid';
    link.updated_at = at;
    this.payments.set(payment.payment_id, {
      account: link.account,
      linkId: link.id,
      amount: payment.amount,
      refunded: 0,
    });
    await this.sendForAccount(link.account, 'payment_link.paid', {
      payment_link: { entity: this.answer(link) },
      payment: {
        entity: {
          id: payment.payment_id,
          entity: 'payment',
          amount: payment.amount,
          currency: 'INR',
          status: 'captured',
          method: 'card',
          captured: true,
          // What a real payment carries about the payer: Replyo must not keep it.
          email: 'payer@example.com',
          contact: '+919999999999',
          created_at: at,
        },
      },
      order: { entity: { id: id('order'), amount: link.amount, status: 'paid' } },
    });
    return payment;
  }

  /** Cancels a link still waiting; anything else is Razorpay's 400. */
  async cancelLink(account: FakeRazorpayAccount, linkId: string) {
    const link = this.linkNow(linkId);
    if (!link || link.account !== account.keyId) {
      throw new FakeRazorpayRefusal(400, 'The id provided does not exist');
    }
    if (link.status === 'paid' || link.status === 'partially_paid') {
      throw new FakeRazorpayRefusal(400, 'cannot cancel or expire a paid link');
    }
    if (link.status !== 'created') {
      throw new FakeRazorpayRefusal(400, 'cannot cancel or expire an expired link');
    }
    link.status = 'cancelled';
    link.cancelled_at = now();
    link.updated_at = now();
    await this.sendForAccount(link.account, 'payment_link.cancelled', {
      payment_link: { entity: this.answer(link) },
    });
    return link;
  }

  /** Its time runs out now (a test, or the control API), and Razorpay says so. */
  async expireLink(linkId: string) {
    const link = this.paymentLinks.get(linkId);
    if (!link) throw new FakeRazorpayRefusal(400, 'The id provided does not exist');
    if (link.status === 'created') {
      link.status = 'expired';
      link.expire_by = Math.min(link.expire_by, now());
      link.expired_at = now();
      link.updated_at = now();
      await this.sendForAccount(link.account, 'payment_link.expired', {
        payment_link: { entity: this.answer(link) },
      });
    }
    return link;
  }

  refund(
    account: FakeRazorpayAccount,
    paymentId: string,
    body: { amount?: unknown; receipt?: unknown; notes?: unknown },
    idempotencyKey: string | undefined,
  ): FakeRefund {
    const payment = this.payments.get(paymentId);
    if (!payment || payment.account !== account.keyId) {
      throw new FakeRazorpayRefusal(400, 'The id provided does not exist');
    }
    const asked = JSON.stringify({ amount: body.amount, receipt: body.receipt, notes: body.notes });
    if (idempotencyKey) {
      const earlier = this.refundKeys.get(`${account.keyId}:${idempotencyKey}`);
      if (earlier) {
        if (earlier.body !== asked) {
          throw new FakeRazorpayRefusal(400, 'The request body does not match the earlier one.');
        }
        return earlier.refund;
      }
    }
    if (account.failRefunds > 0) {
      account.failRefunds -= 1;
      throw new FakeRazorpayRefusal(
        400,
        'Your account does not have enough balance to carry out the refund operation.',
      );
    }
    const left = payment.amount - payment.refunded;
    if (left <= 0)
      throw new FakeRazorpayRefusal(400, 'The payment has been fully refunded already');
    const amount = body.amount === undefined ? left : body.amount;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 100) {
      throw new FakeRazorpayRefusal(400, 'The amount must be at least INR 1.00.');
    }
    if (amount > left) {
      throw new FakeRazorpayRefusal(
        400,
        'The refund amount provided is greater than amount captured.',
      );
    }
    const receipt = typeof body.receipt === 'string' ? body.receipt : null;
    if (
      receipt &&
      [...this.refunds.values()].some((r) => r.payment_id === paymentId && r.receipt === receipt)
    ) {
      throw new FakeRazorpayRefusal(400, 'Duplicate receipt found for this refund request.');
    }
    const refund: FakeRefund & { account: string } = {
      id: plainId('rfnd'),
      entity: 'refund',
      amount,
      currency: 'INR',
      payment_id: paymentId,
      notes: (body.notes ?? {}) as Record<string, string>,
      receipt,
      status: 'processed',
      speed_requested: 'normal',
      speed_processed: 'normal',
      created_at: now(),
      account: account.keyId,
    };
    payment.refunded += amount;
    this.refunds.set(refund.id, refund);
    const answer = this.answerRefund(refund);
    if (idempotencyKey) {
      this.refundKeys.set(`${account.keyId}:${idempotencyKey}`, { body: asked, refund: answer });
    }
    return answer;
  }

  /** Without the fake's own bookkeeping. */
  answer(link: FakePaymentLink & { account?: string }): FakePaymentLink {
    const { account: _account, ...shown } = link;
    return shown;
  }

  answerRefund(refund: FakeRefund & { account?: string }): FakeRefund {
    const { account: _account, ...shown } = refund;
    return shown;
  }

  /** A webhook to a business's own address, signed with its own webhook secret. */
  async sendForAccount(keyId: string, event: string, payload: Record<string, unknown>) {
    const target = this.accounts.get(keyId)?.webhook;
    if (!target) return;
    const eventId = id('evt');
    const body = JSON.stringify({
      entity: 'event',
      account_id: `acc_${keyId.slice(-8)}`,
      event,
      contains: Object.keys(payload),
      payload,
      created_at: now(),
    });
    const signature = createHmac('sha256', target.secret).update(body).digest('hex');
    let status = 0;
    try {
      const res = await fetch(target.url, {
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

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** A payment link's page: the amount, what it is for, and the test card that pays it. */
const PAYMENT_LINK_PAGE = (link: FakePaymentLink) => {
  const amount = `₹${(link.amount / 100).toLocaleString('en-IN', { minimumFractionDigits: link.amount % 100 ? 2 : 0 })}`;
  const state =
    link.status === 'created'
      ? `<form method="post" action="/razorpay/pay/${link.id}/pay"><button name="result" value="success" style="font-size:1rem;padding:.6rem 1rem">Pay with test card 4111 1111 1111 1111</button></form>
<form method="post" action="/razorpay/pay/${link.id}/pay" style="margin-top:.75rem"><button name="result" value="failure" style="font-size:1rem;padding:.6rem 1rem">Use a card that fails</button></form>`
      : `<p><strong>${link.status === 'paid' ? 'Paid' : link.status === 'expired' ? 'This payment link has expired.' : 'This payment link was cancelled.'}</strong></p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fake Razorpay payment</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;line-height:1.5;padding:0 1rem">
<p style="color:#6b7280">Fake Razorpay · test mode · no real money</p>
<h1>Pay ${escapeHtml(amount)}</h1>
<p>${escapeHtml(link.description)}</p>
${state}
</body></html>`;
};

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

  // ---- A business's own account: payment links and refunds (bookings' advances) ----
  const accountAuth = (req: Request, res: Response, next: () => void) => {
    fake.calls.push({ method: req.method, path: req.path });
    const account = fake.accountOf(req);
    if (!account) {
      res.status(401).json({
        error: { code: 'BAD_REQUEST_ERROR', description: 'The api key provided is invalid' },
      });
      return;
    }
    res.locals.account = account;
    next();
  };
  const accountIn = (res: Response) => res.locals.account as FakeRazorpayAccount;
  const refused = (res: Response, err: unknown) => {
    if (!(err instanceof FakeRazorpayRefusal)) throw err;
    res.status(err.status).json({
      error: { code: 'BAD_REQUEST_ERROR', description: err.description },
    });
  };
  const ownLink = (res: Response, linkId: string) => {
    const link = fake.linkNow(linkId);
    return link && link.account === accountIn(res).keyId ? link : undefined;
  };

  router.post('/razorpay/v1/payment_links', accountAuth, json, (req, res) => {
    try {
      const link = fake.createPaymentLink(
        accountIn(res),
        (req.body ?? {}) as Record<string, unknown>,
      );
      res.json(fake.answer(link));
    } catch (err) {
      refused(res, err);
    }
  });
  router.get('/razorpay/v1/payment_links', accountAuth, (req, res) => {
    const reference = typeof req.query.reference_id === 'string' ? req.query.reference_id : '';
    const links = [...fake.paymentLinks.keys()]
      .map((linkId) => ownLink(res, linkId))
      .filter((link) => link !== undefined)
      .filter((link) => !reference || link.reference_id === reference);
    res.json({ payment_links: links.map((link) => fake.answer(link)) });
  });
  router.get('/razorpay/v1/payment_links/:id', accountAuth, (req, res) => {
    const link = ownLink(res, String(req.params.id));
    if (!link) return notFound(res);
    res.json(fake.answer(link));
  });
  router.post('/razorpay/v1/payment_links/:id/cancel', accountAuth, json, async (req, res) => {
    try {
      res.json(fake.answer(await fake.cancelLink(accountIn(res), String(req.params.id))));
    } catch (err) {
      refused(res, err);
    }
  });
  router.post('/razorpay/v1/payments/:id/refund', accountAuth, json, (req, res) => {
    try {
      const body = (req.body ?? {}) as { amount?: unknown; receipt?: unknown; notes?: unknown };
      res.json(
        fake.refund(accountIn(res), String(req.params.id), body, req.get('x-refund-idempotency')),
      );
    } catch (err) {
      refused(res, err);
    }
  });
  router.get('/razorpay/v1/payments/:id/refunds', accountAuth, (req, res) => {
    const payment = fake.payments.get(String(req.params.id));
    if (!payment || payment.account !== accountIn(res).keyId) return notFound(res);
    const items = [...fake.refunds.values()]
      .filter((r) => r.payment_id === String(req.params.id))
      .map((r) => fake.answerRefund(r));
    res.json({ entity: 'collection', count: items.length, items });
  });

  // The link's hosted page: what the customer opens from the chat.
  router.get('/razorpay/pay/:id', (req, res) => {
    const link = fake.linkNow(String(req.params.id));
    if (!link) return res.status(404).type('text').send('No such payment link.');
    res.type('html').send(PAYMENT_LINK_PAGE(link));
  });
  router.post(
    '/razorpay/pay/:id/pay',
    express.urlencoded({ extended: false }),
    async (req, res) => {
      const linkId = String(req.params.id);
      const failed = (req.body as { result?: string }).result === 'failure';
      let outcome = failed ? 'Payment failed' : 'Payment successful';
      if (!failed) {
        try {
          await fake.payLink(linkId);
        } catch (err) {
          if (!(err instanceof FakeRazorpayRefusal)) throw err;
          outcome = err.description;
        }
      }
      res
        .type('html')
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake Razorpay</title></head><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto"><h1>${escapeHtml(outcome)}</h1><p>You can close this page and go back to the chat.</p></body></html>`,
        );
    },
  );

  // Control: play Razorpay's side.
  router.post('/_control/razorpay/webhook', json, (req, res) => {
    const target = req.body as RazorpayWebhookTarget & { keyId?: string };
    // With a key id: that business's own webhook (as set in its Razorpay dashboard).
    if (target.keyId) {
      const account = fake.accounts.get(target.keyId);
      if (!account) return res.status(404).json({ error: 'no such account' });
      account.webhook = { url: target.url, secret: target.secret };
    } else {
      fake.webhook = { url: target.url, secret: target.secret };
    }
    res.json({ ok: true });
  });
  router.post('/_control/razorpay/accounts', json, (req, res) => {
    const { keyId, keySecret } = req.body as { keyId?: string; keySecret?: string };
    if (!keyId || !keySecret) return res.status(400).json({ error: 'keyId and keySecret' });
    fake.addAccount(keyId, keySecret);
    res.json({ ok: true });
  });
  router.post('/_control/razorpay/accounts/:keyId/fail-refunds', json, (req, res) => {
    const account = fake.accounts.get(String(req.params.keyId));
    if (!account) return res.status(404).json({ error: 'no such account' });
    account.failRefunds = Number((req.body as { count?: number }).count ?? 1);
    res.json({ ok: true });
  });
  router.get('/_control/razorpay/payment-links', (_req, res) => {
    res.json([...fake.paymentLinks.values()]);
  });
  router.post('/_control/razorpay/payment-links/:id/pay', json, async (req, res) => {
    try {
      const options = (req.body ?? {}) as { late?: boolean; again?: boolean };
      res.json(await fake.payLink(String(req.params.id), options));
    } catch (err) {
      refused(res, err);
    }
  });
  router.post('/_control/razorpay/payment-links/:id/expire', async (req, res) => {
    try {
      res.json(fake.answer(await fake.expireLink(String(req.params.id))));
    } catch (err) {
      refused(res, err);
    }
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
