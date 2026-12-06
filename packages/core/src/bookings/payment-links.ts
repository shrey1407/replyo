import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import {
  RAZORPAY_MIN_LINK_MINUTES,
  RazorpayError,
  type RazorpayPaymentLink,
  type RazorpayRefund,
} from '../billing/razorpay.js';
import type { ToolServices } from '../skills/tool.js';
import { getSkillSettings } from '../skills/settings.js';
import {
  markPaymentsFailing,
  openPaymentAccount,
  type OpenedPaymentAccount,
  type PaymentServices,
} from './payment-account.js';
import { whenText } from './time.js';
import type { Booking } from './views.js';

const { bookingPayments, bookings, notifications } = schema;

/**
 * A booking's advance at Razorpay (docs/BOOKINGS.md §12): its payment link, its payments'
 * refunds, and what its payment status says. Every call to Razorpay is made outside the
 * database's transactions (a slow answer never holds a booking's lock); what must not be lost —
 * a refund owed to a customer — is written down first, in the same transaction as the change
 * that owes it, then tried, and tried again by the worker until Razorpay takes it.
 */

const MINUTE_MS = 60_000;
/**
 * Razorpay wants a link to live at least 15 minutes, by its own clock: one more minute keeps a
 * clock a little behind ours from refusing it. The longer of that and the bot's hold time.
 */
export const paymentHoldMinutes = (holdMinutes: number) =>
  Math.max(RAZORPAY_MIN_LINK_MINUTES + 1, holdMinutes);
/** An approved booking's link lives until its start minus the minimum notice: at most a day. */
export const APPROVED_LINK_MAX_MS = 24 * 60 * MINUTE_MS;
/** Refunds that fail are tried again after these waits; after the last, the owners are emailed. */
export const REFUND_RETRY_MINUTES = [1, 5, 15, 60] as const;
/** One try of a refund holds it this long, so two workers never try the same one at once. */
const REFUND_LEASE_MS = 2 * MINUTE_MS;

/** The payment services a tool reaches (core/skills/tool.ts). */
export const paymentServicesOf = (
  services: ToolServices,
  extra: Partial<PaymentServices> = {},
): PaymentServices => ({
  ...(services.keyring ? { keyring: services.keyring } : {}),
  ...(services.payments ? { razorpayBaseUrl: services.payments.razorpayBaseUrl } : {}),
  ...extra,
});

/** Work that follows a change, once its transaction has committed. */
export type PaymentWork =
  | { kind: 'refund'; paymentId: string }
  // A link nobody should pay any more (its booking was cancelled): closed, as a courtesy. A
  // payment that still comes is refunded (§12), so failing here loses nothing.
  | { kind: 'cancel_link'; linkId: string };

type PaymentRow = typeof bookingPayments.$inferSelect;

/**
 * A booking's payment status from its payments (§13): a refund that kept failing first (the
 * owners must act), then a payment the business keeps (paid, or kept once the booking ended
 * without happening), then refunds on their way or done, then a link waiting to be paid.
 */
export function paymentStatusOf(
  bookingStatus: Booking['status'],
  payments: readonly Pick<PaymentRow, 'status'>[],
): Booking['paymentStatus'] {
  const has = (status: PaymentRow['status']) => payments.some((p) => p.status === status);
  if (has('refund_failed')) return 'refund_failed';
  if (has('captured')) {
    return ['cancelled', 'no_show', 'expired'].includes(bookingStatus) ? 'kept' : 'paid';
  }
  if (has('refund_pending')) return 'refund_pending';
  if (has('refunded')) return 'refunded';
  return bookingStatus === 'pending_payment' ? 'awaiting' : 'none';
}

/** Brings the booking's payment status up to date with its payments; the booking as it is now. */
export async function refreshPaymentStatus(tx: TenantTx, booking: Booking): Promise<Booking> {
  const rows = await tx
    .select({ status: bookingPayments.status })
    .from(bookingPayments)
    .where(eq(bookingPayments.bookingId, booking.id));
  const status = paymentStatusOf(booking.status, rows);
  if (status === booking.paymentStatus) return booking;
  const [updated] = await tx
    .update(bookings)
    .set({ paymentStatus: status })
    .where(eq(bookings.id, booking.id))
    .returning();
  return updated!;
}

/** The payments of a booking the business keeps (normally one: its advance). */
export function keptPayments(tx: TenantTx, bookingId: string) {
  return tx
    .select()
    .from(bookingPayments)
    .where(and(eq(bookingPayments.bookingId, bookingId), eq(bookingPayments.status, 'captured')))
    .orderBy(asc(bookingPayments.paidAt));
}

/**
 * Owes these payments back, in full: written down now (refund_pending, due at once), tried
 * once the transaction has committed, and again by the worker until Razorpay takes them.
 */
export async function queueRefunds(
  tx: TenantTx,
  payments: readonly PaymentRow[],
  reason: NonNullable<PaymentRow['refundReason']>,
  now: Date,
): Promise<PaymentWork[]> {
  const work: PaymentWork[] = [];
  for (const payment of payments) {
    await tx
      .update(bookingPayments)
      .set({
        status: 'refund_pending',
        refundReason: reason,
        refundAttempts: 0,
        nextRefundAt: now,
        lastError: null,
      })
      .where(eq(bookingPayments.id, payment.id));
    work.push({ kind: 'refund', paymentId: payment.id });
  }
  return work;
}

/** What Razorpay's page says the payment is for: no customer details, only the booking. */
function linkDescription(booking: Booking, timezone: string): string {
  return `${booking.serviceName ?? 'Booking'}, ${whenText('en', booking.startsAt, booking.endsAt, timezone)} (${booking.reference ?? ''})`;
}

const notesOf = (link: RazorpayPaymentLink) =>
  link.notes && !Array.isArray(link.notes) ? link.notes : {};

export type LinkAttempt =
  | { status: 'made'; link: RazorpayPaymentLink }
  // No account connected, or Razorpay refused its keys: the owner must connect again.
  | { status: 'payments_unavailable' }
  // Razorpay didn't answer, or said no for another reason: worth asking again later.
  | { status: 'payment_failed'; error: RazorpayError };

/**
 * A Razorpay payment link for a booking's advance, until `expiresAt` (§12): the reference is the
 * booking's, the notes carry the booking and account IDs, and Razorpay sends no SMS or email —
 * the link goes in the chat. Asked again after a lost answer, the link made the first time is
 * the one used (Razorpay keeps one link per reference).
 */
export async function makePaymentLink(
  db: Db,
  tenantId: string,
  booking: Booking,
  expiresAt: Date,
  services: PaymentServices,
  signal?: AbortSignal,
): Promise<LinkAttempt> {
  const ready = await withTenant(db, tenantId, async (tx) => {
    const opened = await openPaymentAccount(tx, services);
    const { timezone } = await getSkillSettings(tx, booking.botId);
    return opened && opened.account.status === 'ok' ? { opened, timezone } : undefined;
  });
  if (!ready) return { status: 'payments_unavailable' };
  const { client } = ready.opened;
  try {
    const link = await client.createPaymentLink(
      {
        amountPaise: booking.advancePaise,
        description: linkDescription(booking, ready.timezone),
        referenceId: booking.reference ?? booking.id,
        expireBy: expiresAt,
        notes: { replyo_booking: booking.id, replyo_account: tenantId },
      },
      signal,
    );
    return { status: 'made', link };
  } catch (err) {
    if (!(err instanceof RazorpayError)) throw err;
    if (await markPaymentsFailing(db, tenantId, err)) return { status: 'payments_unavailable' };
    // "payment link creation with reference ID already attempted": an earlier try got through
    // but its answer was lost. That link is this booking's, if it can still be paid.
    if (err.status === 400 && /reference/i.test(err.message)) {
      const earlier = await reuseEarlierLink(ready.opened, booking).catch(() => undefined);
      if (earlier) return { status: 'made', link: earlier };
    }
    return { status: 'payment_failed', error: err };
  }
}

async function reuseEarlierLink(opened: OpenedPaymentAccount, booking: Booking) {
  const found = await opened.client.findPaymentLinks(booking.reference ?? booking.id);
  return found.find(
    (link) =>
      notesOf(link).replyo_booking === booking.id &&
      link.status === 'created' &&
      link.amount === booking.advancePaise,
  );
}

/** Closes a link nobody should pay any more; quietly, since a late payment is refunded anyway. */
export async function cancelLinkQuietly(
  db: Db,
  tenantId: string,
  linkId: string,
  services: PaymentServices,
): Promise<void> {
  try {
    const opened = await withTenant(db, tenantId, (tx) => openPaymentAccount(tx, services));
    await opened?.client.cancelPaymentLink(linkId);
  } catch {
    // Paid or expired already, or Razorpay is away: the minute check settles it either way.
  }
}

export type RefundOutcome = 'refunded' | 'retrying' | 'failed' | 'skipped';

/**
 * One try of a refund owed (§12): the whole of what is left of the payment, back through
 * Razorpay. The payment's own ID is the receipt and the idempotency key, so a try whose answer
 * was lost, tried again, never refunds twice. A failure waits and tries again
 * (REFUND_RETRY_MINUTES); after the last, it is "refund failed", the owners are emailed once,
 * and the dashboard can try again.
 */
export async function runRefund(
  db: Db,
  tenantId: string,
  paymentId: string,
  services: PaymentServices,
  now: Date = new Date(),
): Promise<RefundOutcome> {
  // A short lease: another worker (or the request that queued it) skips it meanwhile.
  const [payment] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(bookingPayments)
      .set({ nextRefundAt: new Date(now.getTime() + REFUND_LEASE_MS) })
      .where(
        and(
          eq(bookingPayments.id, paymentId),
          eq(bookingPayments.status, 'refund_pending'),
          lte(bookingPayments.nextRefundAt, now),
        ),
      )
      .returning(),
  );
  if (!payment) return 'skipped';
  const amount = payment.amountPaise - payment.refundedPaise;
  let refundId: string | undefined;
  let problem: string | undefined;
  if (amount > 0) {
    const opened = await withTenant(db, tenantId, (tx) => openPaymentAccount(tx, services));
    if (!opened) {
      problem = 'No Razorpay account is connected: refund it from Razorpay’s own dashboard.';
    } else {
      try {
        const refund = await opened.client.refundPayment(payment.providerPaymentId, {
          amountPaise: amount,
          receipt: payment.id,
          notes: { replyo_booking: payment.bookingId, replyo_payment: payment.id },
        });
        if (refund.status === 'failed') problem = 'Razorpay could not process the refund.';
        else refundId = refund.id;
      } catch (err) {
        if (!(err instanceof RazorpayError)) throw err;
        await markPaymentsFailing(db, tenantId, err);
        // Refunded before (by the dashboard at Razorpay, or a try whose answer was lost).
        const earlier = await opened.client
          .listRefunds(payment.providerPaymentId)
          .catch((): RazorpayRefund[] => []);
        const done = earlier.find((r) => r.status !== 'failed' && r.amount >= amount);
        if (done) refundId = done.id;
        else problem = err.message;
      }
    }
  }
  return withTenant(db, tenantId, async (tx): Promise<RefundOutcome> => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, payment.bookingId))
      .for('update');
    if (problem === undefined) {
      await tx
        .update(bookingPayments)
        .set({
          status: 'refunded',
          ...(refundId ? { refundId } : {}),
          refundedPaise: payment.amountPaise,
          refundedAt: now,
          nextRefundAt: null,
          lastError: null,
        })
        .where(eq(bookingPayments.id, payment.id));
      if (booking) await refreshPaymentStatus(tx, booking);
      return 'refunded';
    }
    const attempts = payment.refundAttempts + 1;
    const wait = REFUND_RETRY_MINUTES[attempts - 1];
    await tx
      .update(bookingPayments)
      .set({
        refundAttempts: attempts,
        lastError: problem.slice(0, 200),
        ...(wait === undefined
          ? { status: 'refund_failed' as const, nextRefundAt: null }
          : { nextRefundAt: new Date(now.getTime() + wait * MINUTE_MS) }),
      })
      .where(eq(bookingPayments.id, payment.id));
    if (wait !== undefined) return 'retrying';
    if (booking) {
      await refreshPaymentStatus(tx, booking);
      // The owners hear once per booking, through the outbox (§12).
      await tx
        .insert(notifications)
        .values({
          tenantId,
          botId: booking.botId,
          kind: 'booking_refund_failed',
          subjectId: booking.id,
        })
        .onConflictDoNothing();
    }
    return 'failed';
  });
}

/** Does the work a change left for after its transaction: refunds tried, links closed. */
export async function settlePaymentWork(
  db: Db,
  tenantId: string,
  work: readonly PaymentWork[],
  services: PaymentServices,
  now: Date = new Date(),
): Promise<void> {
  for (const item of work) {
    if (item.kind === 'refund') await runRefund(db, tenantId, item.paymentId, services, now);
    else await cancelLinkQuietly(db, tenantId, item.linkId, services);
  }
}

/** Refunds a booking still owes, now due (the dashboard's "Refund advance" on a failed one). */
export function owedRefunds(tx: TenantTx, bookingId: string) {
  return tx
    .select()
    .from(bookingPayments)
    .where(
      and(
        eq(bookingPayments.bookingId, bookingId),
        sql`${bookingPayments.status} IN ('refund_pending', 'refund_failed')`,
      ),
    );
}
