import { pgErrorCode, schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, asc, eq, lt, ne } from 'drizzle-orm';
import type pg from 'pg';
import {
  RazorpayError,
  verifyRazorpaySignature,
  type RazorpayPaymentLink,
} from '../billing/razorpay.js';
import { addDays } from '../skills/hours.js';
import { getSkillSettings } from '../skills/settings.js';
import { freeSlots } from './availability.js';
import { bookableService, busyForDates, expirePassedHolds, notifyOwners } from './bookings.js';
import { tellAboutPayment, type PaymentNotice } from './notices.js';
import {
  markPaymentsFailing,
  openPaymentAccount,
  type PaymentServices,
} from './payment-account.js';
import {
  queueRefunds,
  refreshPaymentStatus,
  runRefund,
  type PaymentWork,
  type RefundOutcome,
} from './payment-links.js';
import { bookingRules } from './setup.js';
import { localTime } from './time.js';
import type { Booking } from './views.js';

const { bookingPaymentEvents, bookingPayments, bookings } = schema;

/**
 * When a payment is believed (docs/BOOKINGS.md §12). Replyo learns of a payment twice over — a
 * signed webhook from the business's Razorpay, and the worker asking about every waiting link
 * each minute — and either way asks Razorpay's own API about the link before believing anything
 * (webhook-then-fetch, as billing does). Each payment is believed once (booking_payments is
 * unique by Razorpay's payment ID), whichever way, however often, in whatever order it comes:
 *
 * - the booking still waits for it → confirmed, and the customer told ("Paid ₹500. Booked!");
 * - the link ran out meanwhile and the slot is still free → booked again, confirmed;
 * - the slot went to someone else meanwhile (or the time has passed) → refunded in full, the
 *   customer told, with other free times;
 * - the booking was cancelled meanwhile → refunded in full: a cancellation stands (§12 said
 *   "booked again" for this too; see the note in BOOKINGS.md §12);
 * - a second payment for a booking already paid → refunded in full.
 *
 * A link that runs out unpaid lets the slot go (expired), and the customer is told.
 */

const MINUTE_MS = 60_000;
/** A link the account can't be asked about (its keys refused) still lets its slot go, this late. */
const UNCHECKED_GRACE_MS = 60 * MINUTE_MS;
/** Free times offered with a refund when the slot went to someone else. */
const FREE_TIMES_SHOWN = 3;

/** What a check of one link changed. */
export interface PaymentCheck {
  /** The booking it was about, when there was one. */
  bookingId?: string;
  botId?: string;
  /** Something changed (a payment believed, the slot let go). */
  changed: boolean;
  /** Customer messages queued: the caller hands them to the send queue. */
  sends: string[];
  /** Refunds owed, already written down: the caller tries them now. */
  work: PaymentWork[];
}

const nothing = (): PaymentCheck => ({ changed: false, sends: [], work: [] });

/** A few free times of the same service, from now, for a customer whose slot went. */
async function otherFreeSlots(tx: TenantTx, booking: Booking, now: Date) {
  if (!booking.serviceId) return [];
  const settings = await getSkillSettings(tx, booking.botId);
  const clock = { timezone: settings.timezone, hours: settings.hours };
  const bookable = await bookableService(tx, booking.botId, booking.serviceId, clock);
  if (!bookable || bookable.resources.length === 0) return [];
  const rules = await bookingRules(tx, booking.botId);
  const from = localTime(now, clock.timezone).date;
  const to = addDays(from, Math.min(6, rules.windowDays - 1));
  return freeSlots({
    now,
    timeZone: clock.timezone,
    service: bookable.service,
    resources: bookable.resources,
    from,
    to,
    minNoticeMinutes: rules.minNoticeMinutes,
    windowDays: rules.windowDays,
    busy: await busyForDates(tx, bookable, clock.timezone, from, to),
  })
    .slice(0, FREE_TIMES_SHOWN)
    .map((slot) => ({ startsAt: slot.startsAt, endsAt: slot.endsAt }));
}

/**
 * A late payment for a booking whose link ran out: booked again if its slot is still free and
 * still ahead. The exclusion constraint decides, as for any booking (in a savepoint: a clash
 * leaves the transaction usable for the refund instead).
 */
async function bookAgain(tx: TenantTx, booking: Booking, paidAt: Date, now: Date) {
  if (booking.startsAt <= now) return undefined;
  try {
    return await tx.transaction(async (savepoint) => {
      const sp = savepoint as unknown as TenantTx;
      await expirePassedHolds(sp, booking.resourceId, booking.startsAt, booking.busyUntil, now);
      const [again] = await sp
        .update(bookings)
        .set({ status: 'confirmed', holdExpiresAt: null, paidAt })
        .where(eq(bookings.id, booking.id))
        .returning();
      return again;
    });
  } catch (err) {
    if (pgErrorCode(err) === '23P01') return undefined;
    throw err;
  }
}

/** One payment, believed for the first time: what it does to its booking. */
async function believe(
  tx: TenantTx,
  booking: Booking,
  payment: typeof bookingPayments.$inferSelect,
  now: Date,
): Promise<{ booking: Booking; notice: PaymentNotice; work: PaymentWork[] }> {
  const others = await tx
    .select({ id: bookingPayments.id })
    .from(bookingPayments)
    .where(
      and(
        eq(bookingPayments.bookingId, booking.id),
        ne(bookingPayments.id, payment.id),
        eq(bookingPayments.status, 'captured'),
      ),
    );
  const amountPaise = payment.amountPaise;
  const refund = async (
    reason: 'double_payment' | 'slot_taken' | 'booking_gone',
    notice: PaymentNotice,
  ) => ({ booking, notice, work: await queueRefunds(tx, [payment], reason, now) });

  if (others.length > 0) return refund('double_payment', { kind: 'refunded_double', amountPaise });
  if (booking.status === 'pending_payment') {
    const [paid] = await tx
      .update(bookings)
      .set({ status: 'confirmed', holdExpiresAt: null, paidAt: payment.paidAt })
      .where(eq(bookings.id, booking.id))
      .returning();
    // Booked now: the owners hear about it (once per booking).
    await notifyOwners(tx, paid!, 'booking_new');
    return { booking: paid!, notice: { kind: 'paid', amountPaise }, work: [] };
  }
  if (booking.status === 'expired') {
    const again = await bookAgain(tx, booking, payment.paidAt, now);
    if (again) {
      await notifyOwners(tx, again, 'booking_new');
      return { booking: again, notice: { kind: 'paid', amountPaise }, work: [] };
    }
    return refund('slot_taken', {
      kind: 'refunded_slot_taken',
      amountPaise,
      freeSlots: await otherFreeSlots(tx, booking, now),
    });
  }
  if (booking.status === 'cancelled') {
    return refund('booking_gone', { kind: 'refunded_cancelled', amountPaise });
  }
  // A booking already settled another way (confirmed, done): this payment is one too many.
  return refund('double_payment', { kind: 'refunded_double', amountPaise });
}

/** Is a link over at Razorpay, so nothing more can be paid on it? */
const linkClosed = (link: RazorpayPaymentLink) =>
  link.status === 'expired' || link.status === 'cancelled';

/**
 * What Razorpay says about a booking's link, applied: each captured payment believed once, and
 * a link that ran out unpaid lets its slot go. `link` must come from Razorpay's own API.
 */
export async function applyPaymentLink(
  db: Db,
  tenantId: string,
  link: RazorpayPaymentLink,
  now: Date = new Date(),
): Promise<PaymentCheck> {
  return withTenant(db, tenantId, async (tx): Promise<PaymentCheck> => {
    const [found] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.paymentLinkId, link.id))
      .for('update');
    if (!found) return nothing();
    let booking = found;
    const check: PaymentCheck = { ...nothing(), bookingId: booking.id, botId: booking.botId };
    const captured = (link.payments ?? [])
      .filter((p) => p.status === 'captured' && /^pay_[A-Za-z0-9_-]{1,40}$/.test(p.payment_id))
      .sort((a, b) => a.created_at - b.created_at);
    for (const p of captured) {
      const [payment] = await tx
        .insert(bookingPayments)
        .values({
          tenantId,
          botId: booking.botId,
          bookingId: booking.id,
          providerPaymentId: p.payment_id,
          paymentLinkId: link.id,
          amountPaise: p.amount,
          status: 'captured',
          paidAt: new Date(p.created_at * 1000),
        })
        // Believed before (by the webhook, or last minute's check): nothing more to do.
        .onConflictDoNothing({
          target: [bookingPayments.tenantId, bookingPayments.providerPaymentId],
        })
        .returning();
      if (!payment) continue;
      const outcome = await believe(tx, booking, payment, now);
      booking = await refreshPaymentStatus(tx, outcome.booking);
      check.changed = true;
      check.work.push(...outcome.work);
      const sent = await tellAboutPayment(tx, booking, outcome.notice, now);
      if (sent) check.sends.push(sent);
    }
    if (
      booking.status === 'pending_payment' &&
      linkClosed(link) &&
      (booking.holdExpiresAt?.getTime() ?? 0) <= now.getTime() + MINUTE_MS
    ) {
      booking = await letGo(tx, booking);
      check.changed = true;
      const sent = await tellAboutPayment(tx, booking, { kind: 'payment_expired' }, now);
      if (sent) check.sends.push(sent);
    }
    return check;
  });
}

/** The link ran out unpaid: the slot is free again (§12). */
async function letGo(tx: TenantTx, booking: Booking): Promise<Booking> {
  const [expired] = await tx
    .update(bookings)
    .set({ status: 'expired' })
    .where(eq(bookings.id, booking.id))
    .returning();
  return refreshPaymentStatus(tx, expired!);
}

/**
 * Asks Razorpay about one booking's link and applies the answer (the minute check, and every
 * webhook). A link whose time is up but that Razorpay still takes payments on (its clock behind
 * ours) is closed first, so nothing can be paid after its slot goes.
 */
export async function checkPaymentLink(
  db: Db,
  tenantId: string,
  bookingId: string,
  services: PaymentServices,
  now: Date = new Date(),
): Promise<PaymentCheck> {
  const found = await withTenant(db, tenantId, async (tx) => {
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId));
    if (!booking?.paymentLinkId) return undefined;
    return { booking, opened: await openPaymentAccount(tx, services) };
  });
  if (!found) return nothing();
  const { booking, opened } = found;
  const linkId = booking.paymentLinkId!;
  const timeUp = (booking.holdExpiresAt?.getTime() ?? 0) <= now.getTime();
  const overdue =
    booking.status === 'pending_payment' &&
    (booking.holdExpiresAt?.getTime() ?? 0) + UNCHECKED_GRACE_MS <= now.getTime();
  let link: RazorpayPaymentLink;
  try {
    if (!opened) {
      // Nothing to ask (disconnected, or no keyring here): only a slot overdue is let go.
      if (!overdue) return nothing();
      throw new RazorpayError(0, 'not_connected', 'no payment account');
    }
    link = await opened.client.fetchPaymentLink(linkId);
    if (booking.status === 'pending_payment' && timeUp && link.status === 'created') {
      link = await opened.client
        .cancelPaymentLink(linkId)
        .catch(() => opened.client.fetchPaymentLink(linkId));
    }
  } catch (err) {
    if (!(err instanceof RazorpayError)) throw err;
    await markPaymentsFailing(db, tenantId, err);
    // Nobody can ask Razorpay about it (keys refused, or gone): its slot can't wait forever.
    if (!overdue) throw err;
    return withTenant(db, tenantId, async (tx) => {
      const [current] = await tx
        .select()
        .from(bookings)
        .where(and(eq(bookings.id, bookingId), eq(bookings.status, 'pending_payment')))
        .for('update');
      if (!current) return nothing();
      const gone = await letGo(tx, current);
      const sent = await tellAboutPayment(tx, gone, { kind: 'payment_expired' }, now);
      return {
        bookingId,
        botId: gone.botId,
        changed: true,
        sends: sent ? [sent] : [],
        work: [],
      };
    });
  }
  return applyPaymentLink(db, tenantId, link, now);
}

/**
 * One webhook delivery to an account's address (§12): the account named by its public ID, the
 * signature checked with that account's own webhook secret over the raw body, the event acted on
 * once. Whatever it says, the link it names is fetched from Razorpay and that is applied; a link
 * of another account (or none of this account's) changes nothing.
 */
export async function handleBookingPaymentWebhook(
  deps: { db: Db; pool: pg.Pool; services: PaymentServices },
  input: {
    publicId: string;
    rawBody: Buffer;
    signature: string | undefined;
    eventId: string;
    now?: Date;
  },
): Promise<
  {
    result: 'unknown_account' | 'bad_signature' | 'malformed' | 'duplicate' | 'applied' | 'ignored';
    tenantId?: string;
  } & PaymentCheck
> {
  const now = input.now ?? new Date();
  const { rows } = await deps.pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM resolve_booking_payment_account($1)',
    [input.publicId],
  );
  const tenantId = rows[0]?.tenant_id;
  if (!tenantId) return { result: 'unknown_account', ...nothing() };
  const signed = await withTenant(deps.db, tenantId, async (tx) => {
    const opened = await openPaymentAccount(tx, deps.services);
    return (
      opened !== undefined &&
      verifyRazorpaySignature(input.rawBody, input.signature, opened.webhookSecret())
    );
  });
  if (!signed) return { result: 'bad_signature', tenantId, ...nothing() };
  let body: { event?: unknown; payload?: { payment_link?: { entity?: { id?: unknown } } } };
  try {
    body = JSON.parse(input.rawBody.toString('utf8')) as typeof body;
  } catch {
    return { result: 'malformed', tenantId, ...nothing() };
  }
  const [seen] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ id: bookingPaymentEvents.id })
      .from(bookingPaymentEvents)
      .where(eq(bookingPaymentEvents.eventId, input.eventId)),
  );
  if (seen) return { result: 'duplicate', tenantId, ...nothing() };
  const event = typeof body.event === 'string' ? body.event.slice(0, 64) : 'unknown';
  const linkId = body.payload?.payment_link?.entity?.id;
  let check = nothing();
  let result: 'applied' | 'ignored' = 'ignored';
  if (event.startsWith('payment_link.') && typeof linkId === 'string') {
    const [booking] = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({ id: bookings.id })
        .from(bookings)
        .where(eq(bookings.paymentLinkId, linkId.slice(0, 60))),
    );
    if (booking) {
      check = await checkPaymentLink(deps.db, tenantId, booking.id, deps.services, now);
      result = 'applied';
    }
  }
  // Written down after it was acted on: a delivery that failed halfway is acted on again.
  await withTenant(deps.db, tenantId, (tx) =>
    tx
      .insert(bookingPaymentEvents)
      .values({ tenantId, eventId: input.eventId, event: event || 'unknown' })
      .onConflictDoNothing(),
  );
  return { result, tenantId, ...check };
}

export interface PaymentSweepDependencies {
  pool: pg.Pool;
  db: Db;
  services: PaymentServices;
  logger: { warn(obj: object, msg?: string): void };
}

export interface PaymentSweepResult {
  linksChecked: number;
  refunds: Record<RefundOutcome, number>;
  eventsCleared: number;
  /** Customer messages queued: the worker puts them on the send queue. */
  sends: { tenantId: string; messageId: string }[];
}

/**
 * The worker's minute check (§12): every waiting link asked about (and those that ended in the
 * last half hour, for a payment that was on its way), refunds due tried, old webhook event IDs
 * forgotten. One look across accounts finds the work (IDs only, migration 0030's
 * booking_payments_work); each piece is then done inside its own account.
 */
export async function sweepBookingPayments(
  deps: PaymentSweepDependencies,
  options: { onlyTenants?: readonly string[]; limit?: number; now?: () => Date } = {},
): Promise<PaymentSweepResult> {
  const now = () => options.now?.() ?? new Date();
  const { rows } = await deps.pool.query<{ kind: string; tenant_id: string; id: string }>(
    'SELECT kind, tenant_id, id FROM booking_payments_work($1, $2::uuid[])',
    [options.limit ?? 200, options.onlyTenants ? [...options.onlyTenants] : null],
  );
  const done: PaymentSweepResult = {
    linksChecked: 0,
    refunds: { refunded: 0, retrying: 0, failed: 0, skipped: 0 },
    eventsCleared: 0,
    sends: [],
  };
  const refund = async (tenantId: string, paymentId: string) => {
    done.refunds[await runRefund(deps.db, tenantId, paymentId, deps.services, now())] += 1;
  };
  for (const row of rows) {
    try {
      if (row.kind === 'check_link' || row.kind === 'check_late') {
        const check = await checkPaymentLink(deps.db, row.tenant_id, row.id, deps.services, now());
        done.linksChecked += 1;
        for (const messageId of check.sends)
          done.sends.push({ tenantId: row.tenant_id, messageId });
        for (const item of check.work) {
          if (item.kind === 'refund') await refund(row.tenant_id, item.paymentId);
        }
      } else if (row.kind === 'refund') {
        await refund(row.tenant_id, row.id);
      } else if (row.kind === 'old_events') {
        const cleared = await withTenant(deps.db, row.tenant_id, (tx) =>
          tx
            .delete(bookingPaymentEvents)
            .where(lt(bookingPaymentEvents.receivedAt, new Date(now().getTime() - 90 * 86_400_000)))
            .returning({ id: bookingPaymentEvents.id }),
        );
        done.eventsCleared += cleared.length;
      }
    } catch (err) {
      // IDs only: the next minute tries again.
      deps.logger.warn({ err, kind: row.kind, id: row.id }, 'booking payments step failed');
    }
  }
  return done;
}

/** The payments believed for a booking, oldest first (the dashboard's details, tests). */
export function paymentsOf(tx: TenantTx, bookingId: string) {
  return tx
    .select()
    .from(bookingPayments)
    .where(eq(bookingPayments.bookingId, bookingId))
    .orderBy(asc(bookingPayments.paidAt));
}
