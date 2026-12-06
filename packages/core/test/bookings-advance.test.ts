/**
 * Bookings' advances, the pure parts (docs/BOOKINGS.md §11–§13): how much an advance is, which
 * advances a price can take, what a booking's payment status says, how long a payment link
 * lives, and the webhook signature check the advance's webhooks go through.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AdvanceInput,
  advancePaise,
  advanceProblem,
  maskKeyId,
  NO_ADVANCE,
  paymentHoldMinutes,
  paymentStatusOf,
  paymentWebhookUrl,
  RAZORPAY_MIN_LINK_MINUTES,
  verifyRazorpaySignature,
} from '../src/index.js';

describe('the advance (§11)', () => {
  it('is nothing, the full price, a fixed amount, or a percentage', () => {
    expect(advancePaise(120_000, NO_ADVANCE)).toBe(0);
    expect(advancePaise(120_000, { kind: 'full', value: null })).toBe(120_000);
    expect(advancePaise(120_000, { kind: 'fixed', value: 50_000 })).toBe(50_000);
    expect(advancePaise(120_000, { kind: 'percent', value: 25 })).toBe(30_000);
  });

  it('rounds a percentage up to whole rupees, never past the price', () => {
    // 30% of ₹1,199 is ₹359.70: ₹360 reads better in a chat.
    expect(advancePaise(119_900, { kind: 'percent', value: 30 })).toBe(36_000);
    // 1% of ₹150 is ₹1.50: ₹2.
    expect(advancePaise(15_000, { kind: 'percent', value: 1 })).toBe(200);
    // Whole rupees exactly stay as they are (no float creeping a rupee up).
    expect(advancePaise(100_000, { kind: 'percent', value: 33 })).toBe(33_000);
    expect(advancePaise(70_000, { kind: 'percent', value: 10 })).toBe(7_000);
    // 100% of ₹1,199.50 rounds up to ₹1,200, past the price: the price it is.
    expect(advancePaise(119_950, { kind: 'percent', value: 100 })).toBe(119_950);
  });

  it('never asks more than the price, and nothing for a free service', () => {
    expect(advancePaise(40_000, { kind: 'fixed', value: 50_000 })).toBe(40_000);
    expect(advancePaise(0, { kind: 'full', value: null })).toBe(0);
    expect(advancePaise(0, { kind: 'percent', value: 50 })).toBe(0);
  });

  it('says why an advance does not suit a price (Razorpay takes nothing under ₹1)', () => {
    expect(advanceProblem(120_000, { kind: 'fixed', value: 50_000 })).toBeUndefined();
    expect(advanceProblem(0, NO_ADVANCE)).toBeUndefined();
    expect(advanceProblem(0, { kind: 'full', value: null })).toMatch(/free service/);
    expect(advanceProblem(50, { kind: 'percent', value: 50 })).toMatch(/at least ₹1/);
    expect(advanceProblem(40_000, { kind: 'fixed', value: 50_000 })).toMatch(/at most the price/);
    expect(advanceProblem(100, { kind: 'full', value: null })).toBeUndefined();
  });

  it('takes exactly the shapes the dashboard sends', () => {
    expect(AdvanceInput.parse({ kind: 'none' })).toEqual({ kind: 'none', value: null });
    expect(AdvanceInput.parse({ kind: 'full', value: null })).toEqual({
      kind: 'full',
      value: null,
    });
    expect(AdvanceInput.parse({ kind: 'fixed', value: 50_000 })).toEqual({
      kind: 'fixed',
      value: 50_000,
    });
    for (const bad of [
      { kind: 'fixed', value: 99 },
      { kind: 'fixed' },
      { kind: 'fixed', value: 100.5 },
      { kind: 'percent', value: 0 },
      { kind: 'percent', value: 101 },
      { kind: 'deposit', value: 10 },
      { kind: 'full', value: 5 },
      { kind: 'none', extra: true },
    ]) {
      expect(AdvanceInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('a booking’s payment status (§13)', () => {
  const p = (...statuses: ('captured' | 'refund_pending' | 'refunded' | 'refund_failed')[]) =>
    statuses.map((status) => ({ status }));

  it('waits for a payment, then is paid; kept once the booking ends without happening', () => {
    expect(paymentStatusOf('pending_payment', [])).toBe('awaiting');
    expect(paymentStatusOf('confirmed', [])).toBe('none');
    expect(paymentStatusOf('confirmed', p('captured'))).toBe('paid');
    expect(paymentStatusOf('completed', p('captured'))).toBe('paid');
    expect(paymentStatusOf('no_show', p('captured'))).toBe('kept');
    expect(paymentStatusOf('cancelled', p('captured'))).toBe('kept');
  });

  it('shows a refund on its way or done, and a failed one above everything', () => {
    expect(paymentStatusOf('cancelled', p('refund_pending'))).toBe('refund_pending');
    expect(paymentStatusOf('cancelled', p('refunded'))).toBe('refunded');
    expect(paymentStatusOf('expired', p('refunded'))).toBe('refunded');
    // A second payment refunded on a booking still paid: it is still paid.
    expect(paymentStatusOf('confirmed', p('captured', 'refund_pending'))).toBe('paid');
    expect(paymentStatusOf('confirmed', p('captured', 'refund_failed'))).toBe('refund_failed');
  });
});

describe('a payment link’s life (§12)', () => {
  it('is the longer of Razorpay’s minimum (and a minute for clocks) and the hold time', () => {
    expect(RAZORPAY_MIN_LINK_MINUTES).toBe(15);
    expect(paymentHoldMinutes(10)).toBe(16);
    expect(paymentHoldMinutes(2)).toBe(16);
    expect(paymentHoldMinutes(30)).toBe(30);
  });
});

describe('the payment account (§11, §14)', () => {
  it('shows only the end of the key id, and a webhook address that names the account only', () => {
    expect(maskKeyId('rzp_test_AbCdEf1234567890')).toBe('rzp_test_••••7890');
    expect(paymentWebhookUrl('https://api.replyo.example/', 'pub_abc')).toBe(
      'https://api.replyo.example/webhooks/razorpay/bookings/pub_abc',
    );
  });

  it('believes a webhook only with its own account’s signature over the raw body', () => {
    const secret = 'the-business-webhook-secret';
    const raw = Buffer.from('{"event":"payment_link.paid","payload":{}}');
    const signed = createHmac('sha256', secret).update(raw).digest('hex');
    expect(verifyRazorpaySignature(raw, signed, secret)).toBe(true);
    // Another account's secret, a body changed after signing, or no signature: no.
    expect(verifyRazorpaySignature(raw, signed, 'another-account-secret')).toBe(false);
    expect(verifyRazorpaySignature(Buffer.from(`${raw.toString()} `), signed, secret)).toBe(false);
    expect(verifyRazorpaySignature(raw, undefined, secret)).toBe(false);
    expect(verifyRazorpaySignature(raw, signed.toUpperCase(), secret)).toBe(false);
  });
});
