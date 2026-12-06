import type { schema } from '@replyo/db';
import { z } from 'zod';
import { RAZORPAY_MIN_AMOUNT_PAISE } from '../billing/razorpay.js';

/**
 * A service's advance (docs/BOOKINGS.md §11): what a customer pays online to confirm a booking
 * made in the chat — nothing, the full price, a fixed amount, or a percentage of the price. Pure
 * maths, unit-tested on its own (bookings-advance.test.ts): the hold works the amount out once,
 * and the booking keeps it like the price, so a later edit to the service changes nothing for a
 * booking already made.
 */

export type AdvanceKind = schema.AdvanceKind;

export interface Advance {
  kind: AdvanceKind;
  /** fixed: paise; percent: 1–100; none and full: null. */
  value: number | null;
}

export const NO_ADVANCE: Readonly<Advance> = { kind: 'none', value: null };

/** POST and PATCH /booking-services: `advance`. Default: none. */
export const AdvanceInput = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('none'), value: z.null().optional() }).strict(),
    z.object({ kind: z.literal('full'), value: z.null().optional() }).strict(),
    z
      .object({
        kind: z.literal('fixed'),
        // Paise: ₹500 is 50000. Razorpay takes nothing under ₹1.
        value: z
          .number()
          .int()
          .min(RAZORPAY_MIN_AMOUNT_PAISE, 'a fixed advance is at least ₹1 (100 paise)')
          .max(1_000_000_000),
      })
      .strict(),
    z
      .object({
        kind: z.literal('percent'),
        value: z.number().int().min(1, 'a percentage from 1 to 100').max(100),
      })
      .strict(),
  ])
  .transform((advance): Advance => ({
    kind: advance.kind,
    value: advance.kind === 'fixed' || advance.kind === 'percent' ? advance.value : null,
  }));

/**
 * The advance in paise for a price. A percentage is rounded up to whole rupees (₹359.70 asks
 * for ₹360: a round number reads better in a chat), never above the price. None, or a free
 * service: 0.
 */
export function advancePaise(pricePaise: number, advance: Advance): number {
  if (pricePaise <= 0) return 0;
  switch (advance.kind) {
    case 'none':
      return 0;
    case 'full':
      return pricePaise;
    case 'fixed':
      return Math.min(advance.value ?? 0, pricePaise);
    case 'percent':
      // Whole numbers until the last step: no rounding error decides a rupee.
      return Math.min(Math.ceil((pricePaise * (advance.value ?? 0)) / 10_000) * 100, pricePaise);
  }
}

/**
 * Why this advance can't go with this price, in words for the owner; undefined when it can.
 * Razorpay takes nothing under ₹1, so any advance needs a price of at least that.
 */
export function advanceProblem(pricePaise: number, advance: Advance): string | undefined {
  if (advance.kind === 'none') return undefined;
  if (pricePaise === 0) return 'advance: a free service takes no advance.';
  if (pricePaise < RAZORPAY_MIN_AMOUNT_PAISE) {
    return 'advance: an advance is at least ₹1, so the price must be at least ₹1.';
  }
  if (advance.kind === 'fixed' && (advance.value ?? 0) > pricePaise) {
    return 'advance: a fixed advance can be at most the price.';
  }
  return undefined;
}

/** A service row's advance, as stored. */
export const advanceOf = (row: { advanceKind: AdvanceKind; advanceValue: number | null }) =>
  ({ kind: row.advanceKind, value: row.advanceValue }) satisfies Advance;
