/**
 * What an account may use, by its billing state and the clock (Phase 6, D-111): one pure
 * function every check shares — adding a bot, inviting someone, an AI reply.
 */
import { describe, expect, it } from 'vitest';
import { limitsNow, monthStart, type AccountBilling, type Plan } from '../src/index.js';

const plan = (id: string, botsMax: number, aiRepliesMax: number, membersMax: number): Plan => ({
  id,
  name: id,
  pricePaise: id === 'trial' ? 0 : 49_900,
  botsMax,
  aiRepliesMax,
  membersMax,
  razorpayPlanId: null,
});
const TRIAL = plan('trial', 10, 500, 10);
const STARTER = plan('starter', 3, 2_000, 3);
const NOW = new Date('2026-11-25T10:00:00Z');
const day = 86_400_000;
const billing = (fields: Partial<AccountBilling>): AccountBilling => ({
  planId: 'starter',
  billingState: 'active',
  trialEndsAt: new Date(NOW.getTime() + 14 * day),
  paidUntil: null,
  graceUntil: null,
  ...fields,
});
const limits = (fields: Partial<AccountBilling>) => limitsNow(billing(fields), STARTER, TRIAL, NOW);

describe('limitsNow', () => {
  it('a trial gives the trial plan until its last day, then nothing', () => {
    expect(limits({ billingState: 'trialing' })).toEqual({
      limits: { bots: 10, aiReplies: 500, members: 10 },
      lapsed: null,
    });
    expect(limits({ billingState: 'trialing', trialEndsAt: new Date(NOW.getTime() - 1) })).toEqual({
      limits: { bots: 0, aiReplies: 0, members: 0 },
      lapsed: 'trial_ended',
    });
  });

  it("an active plan, or one whose payment Razorpay is retrying, gives the plan's limits", () => {
    for (const billingState of ['active', 'past_due', 'comp'] as const) {
      expect(limits({ billingState }).limits).toEqual({ bots: 3, aiReplies: 2_000, members: 3 });
    }
  });

  it('an active plan not heard of for a week past its paid month stops, as a failed payment', () => {
    for (const billingState of ['active', 'past_due'] as const) {
      // Renewed late: still within the 7 days.
      expect(
        limits({ billingState, paidUntil: new Date(NOW.getTime() - 6 * day) }).lapsed,
      ).toBeNull();
      expect(limits({ billingState, paidUntil: new Date(NOW.getTime() - 8 * day) })).toEqual({
        limits: { bots: 0, aiReplies: 0, members: 0 },
        lapsed: 'payment_failed',
      });
    }
    // Given by Replyo: no month to run out.
    expect(
      limits({ billingState: 'comp', paidUntil: new Date(NOW.getTime() - 30 * day) }).lapsed,
    ).toBeNull();
  });

  it('a halted payment keeps the plan for its 7 days of grace, then stops', () => {
    expect(
      limits({ billingState: 'halted', graceUntil: new Date(NOW.getTime() + day) }).lapsed,
    ).toBeNull();
    expect(limits({ billingState: 'halted', graceUntil: new Date(NOW.getTime() - 1) }).lapsed).toBe(
      'payment_failed',
    );
    expect(limits({ billingState: 'halted', graceUntil: null }).lapsed).toBe('payment_failed');
  });

  it('a cancelled plan runs to the end of the month paid for', () => {
    expect(
      limits({ billingState: 'cancelled', paidUntil: new Date(NOW.getTime() + day) }).lapsed,
    ).toBeNull();
    expect(
      limits({ billingState: 'cancelled', paidUntil: new Date(NOW.getTime() - 1) }).lapsed,
    ).toBe('cancelled');
  });

  it('a halted plan cancelled (to pay again, or for good) keeps what grace it had', () => {
    const halted = { paidUntil: new Date(NOW.getTime() - 3 * day) };
    expect(
      limits({ ...halted, billingState: 'cancelled', graceUntil: new Date(NOW.getTime() + day) })
        .lapsed,
    ).toBeNull();
    expect(
      limits({ ...halted, billingState: 'cancelled', graceUntil: new Date(NOW.getTime() - 1) })
        .lapsed,
    ).toBe('cancelled');
  });

  it('AI replies count from the first moment of the month, in UTC', () => {
    expect(monthStart(new Date('2026-11-30T23:59:59Z')).toISOString()).toBe(
      '2026-11-01T00:00:00.000Z',
    );
    expect(monthStart(new Date('2026-12-01T00:00:00Z')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
  });
});
