import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Razorpay's Subscriptions API (Phase 6, D-110): the few calls Replyo makes, and the webhook
 * signature check. Test mode only (the config refuses live keys): this is a demo. Shapes as
 * documented at razorpay.com/docs/api/payments/subscriptions, read 25 Nov 2026; the fake in
 * apps/mock-channels answers the same way.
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

export function createRazorpayClient(options: {
  /** https://api.razorpay.com, or the fake's address. */
  baseUrl: string;
  keyId: string;
  keySecret: string;
  timeoutMs?: number;
}): RazorpayClient {
  const authorization = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString('base64')}`;
  const base = options.baseUrl.replace(/\/+$/, '');

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${base}/v1${path}`, {
        method,
        headers: {
          authorization,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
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
        `Razorpay answered ${res.status}: ${data.error?.description ?? 'no reason given'}`,
      );
    }
    return data as T;
  }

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
