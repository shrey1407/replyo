import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Razorpay's API: the few calls Replyo makes, and the webhook signature check. Test mode only
 * (the config refuses live keys, and so does a business's payment account): this is a demo.
 *
 * - Subscriptions (Phase 6, D-110): Replyo's own billing, with Replyo's keys. Shapes as
 *   documented at razorpay.com/docs/api/payments/subscriptions, read 25 Nov 2026.
 * - Payment links and refunds (bookings milestone 2, docs/BOOKINGS.md §12): a business's
 *   advance, with that business's own keys. Shapes as documented at
 *   razorpay.com/docs/api/payments/payment-links and razorpay.com/docs/api/refunds, read
 *   6 Dec 2026.
 *
 * The fake in apps/mock-channels answers the same way, and enforces the same limits.
 */

export const SUBSCRIPTION_STATUSES = [
  'created',
  'authenticated',
  'active',
  'pending',
  'halted',
  'cancelled',
  'completed',
  'expired',
  'paused',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** The fields of Razorpay's subscription entity Replyo reads. Times are Unix seconds. */
export interface RazorpaySubscription {
  id: string;
  plan_id: string;
  status: SubscriptionStatus;
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  paid_count: number;
  short_url: string | null;
}

export interface RazorpayClient {
  createPlan(input: {
    name: string;
    amountPaise: number;
    notes: Record<string, string>;
  }): Promise<{ id: string }>;
  createSubscription(input: {
    planId: string;
    notes: Record<string, string>;
  }): Promise<RazorpaySubscription>;
  fetchSubscription(id: string): Promise<RazorpaySubscription>;
  /** Moves the subscription to another plan from now on. */
  changePlan(id: string, planId: string): Promise<RazorpaySubscription>;
  cancel(id: string, atCycleEnd: boolean): Promise<RazorpaySubscription>;
}

/** Razorpay said no, or couldn't be reached (status 0). The message is safe to log. */
export class RazorpayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RazorpayError';
  }
}

const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9_-]{1,40}$/;

export interface RazorpayCallOptions {
  /** https://api.razorpay.com, or the fake's address. */
  baseUrl: string;
  keyId: string;
  keySecret: string;
  timeoutMs?: number;
}

/**
 * One authenticated call to Razorpay's API (v1). Razorpay's "no" becomes a RazorpayError with
 * its status, code and description (never the keys); no answer at all is status 0.
 */
function razorpayCaller(options: RazorpayCallOptions) {
  const authorization = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString('base64')}`;
  const base = options.baseUrl.replace(/\/+$/, '');
  return async function call<T>(
    method: string,
    path: string,
    body?: unknown,
    extra: { headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
    let res: Response;
    try {
      res = await fetch(`${base}/v1${path}`, {
        method,
        headers: {
          authorization,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...extra.headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: extra.signal ? AbortSignal.any([timeout, extra.signal]) : timeout,
      });
    } catch {
      throw new RazorpayError(0, 'unreachable', "Razorpay couldn't be reached");
    }
    const data = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; description?: string };
    };
    if (!res.ok) {
      throw new RazorpayError(
        res.status,
        data.error?.code ?? 'error',
        `Razorpay answered ${res.status}: ${(data.error?.description ?? 'no reason given').slice(0, 160)}`,
      );
    }
    return data as T;
  };
}

export function createRazorpayClient(options: RazorpayCallOptions): RazorpayClient {
  const call = razorpayCaller(options);

  const subscriptionPath = (id: string) => {
    if (!SUBSCRIPTION_ID.test(id)) throw new RazorpayError(400, 'bad_id', 'not a subscription ID');
    return `/subscriptions/${id}`;
  };

  return {
    createPlan: ({ name, amountPaise, notes }) =>
      call('POST', '/plans', {
        period: 'monthly',
        interval: 1,
        item: { name, amount: amountPaise, currency: 'INR', description: `${name} (demo price)` },
        notes,
      }),
    createSubscription: ({ planId, notes }) =>
      // A year of months; Razorpay asks for a count. The owner can cancel any time.
      call('POST', '/subscriptions', {
        plan_id: planId,
        total_count: 12,
        quantity: 1,
        customer_notify: 1,
        notes,
      }),
    fetchSubscription: (id) => call('GET', subscriptionPath(id)),
    changePlan: (id, planId) =>
      call('PATCH', subscriptionPath(id), {
        plan_id: planId,
        schedule_change_at: 'now',
        customer_notify: 1,
      }),
    cancel: (id, atCycleEnd) =>
      call('POST', `${subscriptionPath(id)}/cancel`, { cancel_at_cycle_end: atCycleEnd ? 1 : 0 }),
  };
}

// ---- Payment links and refunds: a business's advance (docs/BOOKINGS.md §12) ----

export const PAYMENT_LINK_STATUSES = [
  'created',
  'partially_paid',
  'expired',
  'cancelled',
  'paid',
] as const;
export type PaymentLinkStatus = (typeof PAYMENT_LINK_STATUSES)[number];

/** A payment on a link: Razorpay lists only captured ones. Times are Unix seconds. */
export interface RazorpayLinkPayment {
  payment_id: string;
  amount: number;
  status: string;
  created_at: number;
}

/** The fields of Razorpay's payment link entity Replyo reads. */
export interface RazorpayPaymentLink {
  id: string;
  status: PaymentLinkStatus;
  short_url: string;
  amount: number;
  amount_paid: number;
  reference_id: string | null;
  /** Unix seconds; 0 or null when not set. */
  expire_by: number | null;
  /** An empty object comes back as [] from some of Razorpay's APIs. */
  notes: Record<string, string> | unknown[] | null;
  /** Null until a payment is captured. */
  payments: RazorpayLinkPayment[] | null;
}

export interface RazorpayRefund {
  id: string;
  payment_id: string;
  amount: number;
  /** pending: on its way; processed: done; failed: it didn't go through. */
  status: 'pending' | 'processed' | 'failed';
  receipt: string | null;
  created_at: number;
}

/** Razorpay's smallest payment: ₹1 ("amount should be minimum 100 for INR"). */
export const RAZORPAY_MIN_AMOUNT_PAISE = 100;
/** A payment link must live at least this long ("timestamp must be atleast 15 minutes in future"). */
export const RAZORPAY_MIN_LINK_MINUTES = 15;
/** And at most six months from when it is made. */
export const RAZORPAY_MAX_LINK_DAYS = 180;

export interface RazorpayPaymentsClient {
  /** One harmless call that works only with good keys: a (filtered, empty) list of links. */
  checkKeys(): Promise<void>;
  createPaymentLink(
    input: {
      amountPaise: number;
      description: string;
      /** Unique per Razorpay account, at most 40 characters: the booking's reference. */
      referenceId: string;
      expireBy: Date;
      notes: Record<string, string>;
    },
    signal?: AbortSignal,
  ): Promise<RazorpayPaymentLink>;
  fetchPaymentLink(id: string, signal?: AbortSignal): Promise<RazorpayPaymentLink>;
  /** Links made with this reference (an earlier try whose answer was lost). */
  findPaymentLinks(referenceId: string): Promise<RazorpayPaymentLink[]>;
  /** Only a link still waiting ("created") can be cancelled; anything else is a 400. */
  cancelPaymentLink(id: string): Promise<RazorpayPaymentLink>;
  /**
   * Refunds part or all of a captured payment. `receipt` (also the idempotency key) is the same
   * for every try of one refund: a retry after a lost answer never refunds twice.
   */
  refundPayment(
    paymentId: string,
    input: { amountPaise: number; receipt: string; notes: Record<string, string> },
  ): Promise<RazorpayRefund>;
  /** The refunds made on a payment so far. */
  listRefunds(paymentId: string): Promise<RazorpayRefund[]>;
}

const PAYMENT_LINK_ID = /^plink_[A-Za-z0-9_-]{1,40}$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9_-]{1,40}$/;

export function createRazorpayPaymentsClient(options: RazorpayCallOptions): RazorpayPaymentsClient {
  const call = razorpayCaller(options);
  const checked = (id: string, pattern: RegExp, what: string) => {
    if (!pattern.test(id)) throw new RazorpayError(400, 'bad_id', `not a ${what} ID`);
    return id;
  };
  const linkPath = (id: string) => `/payment_links/${checked(id, PAYMENT_LINK_ID, 'payment link')}`;
  const paymentPath = (id: string) => `/payments/${checked(id, PAYMENT_ID, 'payment')}`;

  return {
    async checkKeys() {
      await call('GET', `/payment_links?reference_id=${encodeURIComponent('replyo-key-check')}`);
    },
    createPaymentLink: (input, signal) =>
      call(
        'POST',
        '/payment_links',
        {
          amount: input.amountPaise,
          currency: 'INR',
          accept_partial: false,
          description: input.description.slice(0, 2048),
          reference_id: input.referenceId.slice(0, 40),
          expire_by: Math.floor(input.expireBy.getTime() / 1000),
          // The link goes in the chat: Razorpay sends no SMS or email, and is given no customer.
          notify: { sms: false, email: false },
          reminder_enable: false,
          notes: input.notes,
        },
        signal ? { signal } : {},
      ),
    fetchPaymentLink: (id, signal) =>
      call('GET', linkPath(id), undefined, signal ? { signal } : {}),
    async findPaymentLinks(referenceId) {
      const found = await call<{ payment_links?: RazorpayPaymentLink[] }>(
        'GET',
        `/payment_links?reference_id=${encodeURIComponent(referenceId)}`,
      );
      return found.payment_links ?? [];
    },
    cancelPaymentLink: (id) => call('POST', `${linkPath(id)}/cancel`),
    refundPayment: (paymentId, input) =>
      call(
        'POST',
        `${paymentPath(paymentId)}/refund`,
        { amount: input.amountPaise, speed: 'normal', receipt: input.receipt, notes: input.notes },
        { headers: { 'x-refund-idempotency': input.receipt } },
      ),
    async listRefunds(paymentId) {
      const found = await call<{ items?: RazorpayRefund[] }>(
        'GET',
        `${paymentPath(paymentId)}/refunds`,
      );
      return found.items ?? [];
    },
  };
}

/**
 * Razorpay signs each webhook's raw body: HMAC-SHA256 with the webhook secret, in hex, in
 * X-Razorpay-Signature. Checked in constant time, before the body is even parsed.
 */
export function verifyRazorpaySignature(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
