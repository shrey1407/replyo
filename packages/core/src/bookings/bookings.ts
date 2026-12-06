import {
  isUniqueViolation,
  pgErrorCode,
  schema,
  withTenant,
  type Db,
  type TenantTx,
} from '@replyo/db';
import { and, asc, count, eq, gt, inArray, lt, lte, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { addDays, type OpeningHours } from '../skills/hours.js';
import { isCallablePhone, normalizePhone } from '../skills/contact-details.js';
import { contactDetailsIn, nameTheyWrote } from '../skills/leads.js';
import { getSkillSettings } from '../skills/settings.js';
import type { ToolChat } from '../skills/tool.js';
import {
  freeSlots,
  freeSlotsByResource,
  keepsBusy,
  withinHours,
  type BusyBooking,
  type SlotResource,
} from './availability.js';
import { advanceOf, advancePaise } from './advance.js';
import { BookingError } from './errors.js';
import { offeredSlot } from './offers.js';
import { paymentsReady, type PaymentServices } from './payment-account.js';
import {
  APPROVED_LINK_MAX_MS,
  cancelLinkQuietly,
  keptPayments,
  makePaymentLink,
  owedRefunds,
  paymentHoldMinutes,
  queueRefunds,
  refreshPaymentStatus,
  type PaymentWork,
} from './payment-links.js';
import { newReference, normalizeReference } from './references.js';
import { bookingRules, type BookingRules } from './setup.js';
import { tellCustomer, type CustomerNotice } from './notices.js';
import { reminderDeliveries } from './reminders.js';
import { instantOf, localTime } from './time.js';
import { bookingView, resourceHours, type Booking, type BookingView } from './views.js';

const {
  bookingResources,
  bookingServiceResources,
  bookingServices,
  bookings,
  contacts,
  messages,
  notifications,
} = schema;

/**
 * Bookings (docs/BOOKINGS.md §3–§6): holding a slot for a chat, confirming it, cancelling and
 * moving it; and the team's side — a booking taken by phone, a block, approving, declining,
 * cancelling, marking what happened. Code decides every one of them; the AI only asks.
 *
 * No double booking is the database's rule (migration 0029's exclusion constraint): two chats
 * can both see a slot free, but only one insert survives. Each insert first marks expired the
 * holds on that resource whose time has passed and that overlap it (a constraint can't use
 * now()), then inserts, in a savepoint: a clash (SQLSTATE 23P01) leaves the transaction usable,
 * so the next resource that can do the service is tried, and the last clash is `slot_taken`.
 */

const MINUTE_MS = 60_000;
const BUSY = [...schema.BUSY_STATUSES];
/** "My bookings": the ones still ahead, at most this many. */
const MY_BOOKINGS_LIMIT = 10;
/** A block covers at most a season. */
const BLOCK_MAX_DAYS = 92;
/** How far back a customer's own words are read for a name or phone they gave. */
const WRITTEN_WINDOW_MS = 86_400_000;

type NewBooking = typeof bookings.$inferInsert;

/** The bot's clock and its opening hours (a resource without hours of its own uses these). */
interface BotClock {
  timezone: string;
  hours: OpeningHours | undefined;
}

async function botClock(tx: TenantTx, botId: string): Promise<BotClock> {
  const settings = await getSkillSettings(tx, botId);
  return { timezone: settings.timezone, hours: settings.hours };
}

/** A service customers can book now, and the resources that can do it, as availability wants. */
export interface Bookable {
  service: typeof bookingServices.$inferSelect;
  resources: SlotResource[];
}

/**
 * A service of this bot that is switched on (any of its own, for the team: `team`), with its
 * resources that are switched on (own hours, else the bot's).
 */
export async function bookableService(
  tx: TenantTx,
  botId: string,
  serviceId: string,
  clock: BotClock,
  options: { team?: boolean } = {},
): Promise<Bookable | undefined> {
  const [service] = await tx
    .select()
    .from(bookingServices)
    .where(
      and(
        eq(bookingServices.id, serviceId),
        eq(bookingServices.botId, botId),
        options.team ? undefined : eq(bookingServices.active, true),
      ),
    );
  if (!service) return undefined;
  const rows = await tx
    .select({ resource: bookingResources })
    .from(bookingServiceResources)
    .innerJoin(bookingResources, eq(bookingResources.id, bookingServiceResources.resourceId))
    .where(and(eq(bookingServiceResources.serviceId, serviceId), eq(bookingResources.active, true)))
    .orderBy(asc(bookingResources.createdAt), asc(bookingResources.id));
  return {
    service,
    resources: rows.map(({ resource }) => ({
      id: resource.id,
      name: resource.name,
      hours: resourceHours(resource) ?? clock.hours,
    })),
  };
}

/** What a chat booking of this service pays online to be confirmed (§11); 0 for none. */
export const serviceAdvance = (bookable: Pick<Bookable, 'service'>) =>
  advancePaise(bookable.service.pricePaise, advanceOf(bookable.service));

/** Bookings and blocks that may keep these resources busy between two instants. */
export async function busyBetween(
  tx: TenantTx,
  resourceIds: readonly string[],
  from: Date,
  to: Date,
): Promise<BusyBooking[]> {
  if (resourceIds.length === 0) return [];
  return tx
    .select({
      resourceId: bookings.resourceId,
      kind: bookings.kind,
      status: bookings.status,
      startsAt: bookings.startsAt,
      busyUntil: bookings.busyUntil,
      holdExpiresAt: bookings.holdExpiresAt,
    })
    .from(bookings)
    .where(
      and(
        inArray(bookings.resourceId, [...resourceIds]),
        inArray(bookings.status, BUSY),
        lt(bookings.startsAt, to),
        gt(bookings.busyUntil, from),
      ),
    );
}

/** What it takes to work out a business's slots between two dates (both included). */
export async function busyForDates(
  tx: TenantTx,
  bookable: Bookable,
  timeZone: string,
  from: string,
  to: string,
): Promise<BusyBooking[]> {
  const span = (bookable.service.durationMinutes + bookable.service.bufferMinutes) * MINUTE_MS;
  return busyBetween(
    tx,
    bookable.resources.map((r) => r.id),
    instantOf(addDays(from, -1), 0, timeZone),
    new Date(instantOf(addDays(to, 2), 0, timeZone).getTime() + span),
  );
}

type SlotCheck =
  | { status: 'free'; resourceIds: string[]; endsAt: Date; busyUntil: Date }
  | { status: 'too_soon' | 'too_far' | 'outside_hours' | 'slot_taken' };

/** Whether `startsAt` is still a free slot of the service, and which resources can take it. */
async function checkStart(
  tx: TenantTx,
  input: {
    bookable: Bookable;
    clock: BotClock;
    rules: Pick<BookingRules, 'minNoticeMinutes' | 'windowDays'>;
    startsAt: Date;
    now: Date;
  },
): Promise<SlotCheck> {
  const { bookable, clock, rules, startsAt, now } = input;
  const date = localTime(startsAt, clock.timezone).date;
  const availability = {
    now,
    timeZone: clock.timezone,
    service: bookable.service,
    resources: bookable.resources,
    from: date,
    to: date,
    minNoticeMinutes: rules.minNoticeMinutes,
    windowDays: rules.windowDays,
    busy: await busyForDates(tx, bookable, clock.timezone, date, date),
  };
  const found = freeSlots(availability).find((s) => s.startsAt.getTime() === startsAt.getTime());
  if (found) {
    return {
      status: 'free',
      resourceIds: found.resourceIds,
      endsAt: found.endsAt,
      busyUntil: found.busyUntil,
    };
  }
  if (startsAt.getTime() < now.getTime() + rules.minNoticeMinutes * MINUTE_MS) {
    return { status: 'too_soon' };
  }
  const today = localTime(now, clock.timezone).date;
  if (startsAt >= instantOf(addDays(today, rules.windowDays), 0, clock.timezone)) {
    return { status: 'too_far' };
  }
  const open = freeSlots({ ...availability, ignoreBusy: true }).some(
    (s) => s.startsAt.getTime() === startsAt.getTime(),
  );
  return { status: open ? 'slot_taken' : 'outside_hours' };
}

/** Holds on this resource whose time has passed and that overlap [from, to): no longer held. */
export async function expirePassedHolds(
  tx: TenantTx,
  resourceId: string,
  from: Date,
  to: Date,
  now: Date,
): Promise<void> {
  await tx
    .update(bookings)
    .set({ status: 'expired' })
    .where(
      and(
        eq(bookings.resourceId, resourceId),
        eq(bookings.status, 'held'),
        lte(bookings.holdExpiresAt, now),
        lt(bookings.startsAt, to),
        gt(bookings.busyUntil, from),
      ),
    );
}

/**
 * Expire-then-insert, in a savepoint. Undefined when the slot is taken (the exclusion
 * constraint said no): the caller's transaction carries on, to try another resource.
 */
async function insertBooking(
  tx: TenantTx,
  values: Omit<NewBooking, 'reference'>,
  now: Date,
): Promise<Booking | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await tx.transaction(async (savepoint) => {
        const sp = savepoint as unknown as TenantTx;
        await expirePassedHolds(sp, values.resourceId, values.startsAt, values.busyUntil, now);
        const [row] = await sp
          .insert(bookings)
          .values({
            ...values,
            ...(values.kind === 'booking' ? { reference: newReference() } : {}),
          })
          .returning();
        return row!;
      });
    } catch (err) {
      if (pgErrorCode(err) === '23P01') return undefined;
      // Two bookings drew the same reference (about one in a million): draw again.
      if (attempt < 5 && isUniqueViolation(err, 'bookings_tenant_id_reference_key')) continue;
      throw err;
    }
  }
}

/** What the person wrote in this chat lately, oldest first: names and phones are read from it. */
async function writtenRecently(tx: TenantTx, conversationId: string, now: Date) {
  const rows = await tx
    .select({ text: messages.text })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, 'inbound'),
        gt(messages.createdAt, new Date(now.getTime() - WRITTEN_WINDOW_MS)),
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(100);
  return rows.map((r) => r.text ?? '');
}

const cleanName = (name: string | null | undefined) => {
  const clean = (name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return clean || null;
};

/**
 * Who the booking is for (§6): the contact's own name unless they gave another (booking for a
 * friend is fine) — a name the AI passes counts only if its words are in what they wrote, so it
 * can't make one up. Phone: the number the app vouched for is verified; one they typed is kept
 * but marked unverified, and only if it really is in their own messages.
 */
async function customerOf(
  tx: TenantTx,
  chat: ToolChat,
  input: { name?: string; phone?: string; verifiedPhone?: string },
  now: Date,
): Promise<Pick<NewBooking, 'customerName' | 'customerPhone' | 'phoneVerified'>> {
  const [contact] = await tx
    .select({ displayName: contacts.displayName, username: contacts.username })
    .from(contacts)
    .where(eq(contacts.id, chat.contactId));
  const written =
    input.name || input.phone ? await writtenRecently(tx, chat.conversationId, now) : [];
  const name =
    input.name && nameTheyWrote(input.name, written)
      ? cleanName(input.name)
      : cleanName(contact?.displayName ?? contact?.username);
  let phone = input.verifiedPhone;
  let verified = phone !== undefined;
  const typed = input.phone ? normalizePhone(input.phone) : undefined;
  if (typed && isCallablePhone(typed)) {
    const theirs = written.map((text) => contactDetailsIn([text]).phone);
    if (theirs.includes(typed)) {
      phone = typed;
      verified = typed === input.verifiedPhone;
    }
  }
  return { customerName: name, customerPhone: phone ?? null, phoneVerified: verified };
}

/** Held, waiting and confirmed bookings of this person still ahead (a held one while held). */
async function activeCount(
  tx: TenantTx,
  botId: string,
  contactId: string,
  now: Date,
): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(bookings)
    .where(
      and(
        eq(bookings.botId, botId),
        eq(bookings.contactId, contactId),
        eq(bookings.kind, 'booking'),
        inArray(bookings.status, BUSY),
        gt(bookings.startsAt, now),
        or(ne(bookings.status, 'held'), gt(bookings.holdExpiresAt, now)),
      ),
    );
  return row?.n ?? 0;
}

/** One hold per chat at a time: a new one lets the old go. */
async function releaseHolds(tx: TenantTx, conversationId: string, now: Date): Promise<void> {
  await tx
    .update(bookings)
    .set({
      status: 'expired',
      holdExpiresAt: sql`least(${bookings.holdExpiresAt}, ${now.toISOString()}::timestamptz)`,
    })
    .where(and(eq(bookings.conversationId, conversationId), eq(bookings.status, 'held')));
}

export interface HoldInput {
  tenantId: string;
  botId: string;
  chat: ToolChat;
  /** "S3": a label find_booking_slots gave this chat. */
  label: string;
  /** A name or phone the person gave (for a friend, say). */
  name?: string;
  phone?: string;
  /** The phone the app vouched for (WhatsApp's sender, Telegram's shared phone). */
  verifiedPhone?: string;
  now?: Date;
}

export type HoldResult =
  | { status: 'held'; booking: Booking; holdMinutes: number }
  | { status: 'too_many_bookings'; max: number }
  | {
      status:
        | 'slot_unknown'
        | 'service_unavailable'
        | 'slot_taken'
        | 'too_soon'
        | 'too_far'
        | 'outside_hours'
        // Milestone 2 (§11): it takes an advance, and no Razorpay account is connected.
        | 'payments_unavailable';
    };

/**
 * The slot as it was offered: only the resources it was offered on (a court the person asked
 * for stays that court), still switched on. Undefined when none of them is.
 */
function offeredOn(bookable: Bookable | undefined, resourceIds: readonly string[]) {
  if (!bookable) return undefined;
  const offered = new Set(resourceIds);
  const resources = bookable.resources.filter((r) => offered.has(r.id));
  return resources.length > 0 ? { ...bookable, resources } : undefined;
}

/** A hold that didn't happen: the chat's earlier hold, released for it, comes back. */
class HoldRefused extends Error {
  constructor(readonly result: Exclude<HoldResult, { status: 'held' }>) {
    super(result.status);
  }
}

/**
 * The customer picked a slot: it is theirs for the bot's hold time, until they confirm. The
 * chat's earlier hold is let go first (one hold per chat, and it mustn't count against the
 * limit or block its own slot) — in a savepoint, so a new hold that fails gives it back.
 */
export async function holdSlot(db: Db, input: HoldInput): Promise<HoldResult> {
  const now = input.now ?? new Date();
  const { chat } = input;
  return withTenant(db, input.tenantId, async (tx): Promise<HoldResult> => {
    const offer = await offeredSlot(tx, chat.conversationId, input.label, now);
    if (!offer) return { status: 'slot_unknown' };
    const clock = await botClock(tx, input.botId);
    const rules = await bookingRules(tx, input.botId);
    const bookable = offeredOn(
      await bookableService(tx, input.botId, offer.serviceId, clock),
      offer.resourceIds,
    );
    if (!bookable) return { status: 'service_unavailable' };
    // An advance is paid online (§11): not while the business has no Razorpay connected.
    if (serviceAdvance(bookable) > 0 && !(await paymentsReady(tx))) {
      return { status: 'payments_unavailable' };
    }
    try {
      return await tx.transaction(async (savepoint) => {
        const sp = savepoint as unknown as TenantTx;
        return holdIn(sp, input, { offer, clock, rules, bookable, now });
      });
    } catch (err) {
      if (err instanceof HoldRefused) return err.result;
      throw err;
    }
  });
}

async function holdIn(
  tx: TenantTx,
  input: HoldInput,
  found: {
    offer: { startsAt: string };
    clock: BotClock;
    rules: BookingRules;
    bookable: Bookable;
    now: Date;
  },
): Promise<HoldResult> {
  const { chat } = input;
  const { clock, rules, bookable, now } = found;
  await releaseHolds(tx, chat.conversationId, now);
  if ((await activeCount(tx, input.botId, chat.contactId, now)) >= rules.maxActivePerCustomer) {
    throw new HoldRefused({ status: 'too_many_bookings', max: rules.maxActivePerCustomer });
  }
  const startsAt = new Date(found.offer.startsAt);
  const check = await checkStart(tx, { bookable, clock, rules, startsAt, now });
  if (check.status !== 'free') throw new HoldRefused({ status: check.status });
  const customer = await customerOf(tx, chat, input, now);
  for (const resourceId of check.resourceIds) {
    const held = await insertBooking(
      tx,
      {
        tenantId: input.tenantId,
        botId: input.botId,
        kind: 'booking',
        status: 'held',
        serviceId: bookable.service.id,
        serviceName: bookable.service.name,
        resourceId,
        startsAt,
        endsAt: check.endsAt,
        busyUntil: check.busyUntil,
        holdExpiresAt: new Date(now.getTime() + rules.holdMinutes * MINUTE_MS),
        pricePaise: bookable.service.pricePaise,
        // Worked out now and kept, like the price (§11).
        advancePaise: serviceAdvance(bookable),
        conversationId: chat.conversationId,
        contactId: chat.contactId,
        ...customer,
        source: 'chat',
      },
      now,
    );
    if (held) return { status: 'held', booking: held, holdMinutes: rules.holdMinutes };
  }
  throw new HoldRefused({ status: 'slot_taken' });
}

/** This person's own booking, by the reference they gave; nobody else's (D-082). */
async function ownBooking(
  tx: TenantTx,
  botId: string,
  contactId: string,
  reference: string,
): Promise<Booking | undefined> {
  const normal = normalizeReference(reference);
  if (!normal) return undefined;
  const [row] = await tx
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.reference, normal),
        eq(bookings.botId, botId),
        eq(bookings.contactId, contactId),
        eq(bookings.kind, 'booking'),
      ),
    )
    .for('update');
  return row;
}

/** The owners hear about it by email, through the outbox (§8): once per booking. */
export async function notifyOwners(
  tx: TenantTx,
  booking: Booking,
  kind: 'booking_new' | 'booking_cancelled',
): Promise<void> {
  await tx
    .insert(notifications)
    .values({ tenantId: booking.tenantId, botId: booking.botId, kind, subjectId: booking.id })
    .onConflictDoNothing();
}

export type ConfirmResult =
  | {
      status: 'confirmed' | 'pending_approval' | 'pending_payment';
      booking: Booking;
      already: boolean;
    }
  | {
      status:
        | 'hold_expired'
        | 'waiting_for_yes'
        | 'not_active'
        // Milestone 2: no Razorpay to take the advance; or Razorpay didn't make the link (the
        // hold stands, so saying yes again in a minute can work).
        | 'payments_unavailable'
        | 'payment_failed';
      booking: Booking;
    }
  | { status: 'not_found' };

/** Has the person written anything in this chat since `since`? (A yes, an answer to a question.) */
async function answeredSince(tx: TenantTx, conversationId: string, since: Date) {
  const [answered] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, 'inbound'),
        gt(messages.createdAt, since),
      ),
    )
    .limit(1);
  return answered !== undefined;
}

/**
 * The person said yes to the summary: the hold becomes a booking — confirmed, or waiting for the
 * owner when the bot asks for approval. Only after they wrote something since the hold: a yes
 * can't come in the same turn as the summary it answers.
 *
 * With an advance (milestone 2, §12) and no approval: a Razorpay payment link for it, made
 * outside the transaction; the booking then waits for the payment (pending_payment), the slot
 * held until the link runs out — the longer of Razorpay's minimum and the bot's hold time.
 */
export async function confirmHold(
  db: Db,
  input: {
    tenantId: string;
    botId: string;
    chat: ToolChat;
    reference: string;
    now?: Date;
    /** Razorpay, for a service with an advance. */
    payments?: PaymentServices;
    /** The tool's own time limit: a slow Razorpay is given up on. */
    signal?: AbortSignal;
  },
): Promise<ConfirmResult> {
  const now = input.now ?? new Date();
  const first = await withTenant(
    db,
    input.tenantId,
    async (
      tx,
    ): Promise<ConfirmResult | { status: 'needs_link'; booking: Booking; rules: BookingRules }> => {
      const booking = await ownBooking(tx, input.botId, input.chat.contactId, input.reference);
      if (!booking) return { status: 'not_found' };
      if (
        booking.status === 'confirmed' ||
        booking.status === 'pending_approval' ||
        booking.status === 'pending_payment'
      ) {
        return { status: booking.status, booking, already: true };
      }
      if (booking.status !== 'held') return { status: 'not_active', booking };
      if ((booking.holdExpiresAt?.getTime() ?? 0) <= now.getTime()) {
        const [expired] = await tx
          .update(bookings)
          .set({ status: 'expired' })
          .where(eq(bookings.id, booking.id))
          .returning();
        return { status: 'hold_expired', booking: expired! };
      }
      if (!(await answeredSince(tx, input.chat.conversationId, booking.createdAt))) {
        return { status: 'waiting_for_yes', booking };
      }
      const rules = await bookingRules(tx, input.botId);
      // With approval on, the link waits for the owner's yes (§12).
      if (booking.advancePaise > 0 && !rules.approvalRequired) {
        return { status: 'needs_link', booking, rules };
      }
      const status = rules.approvalRequired ? 'pending_approval' : 'confirmed';
      const [confirmed] = await tx
        .update(bookings)
        .set({ status, holdExpiresAt: null })
        .where(eq(bookings.id, booking.id))
        .returning();
      await notifyOwners(tx, confirmed!, 'booking_new');
      return { status, booking: confirmed!, already: false };
    },
  );
  if (first.status !== 'needs_link') return first;
  const { booking, rules } = first;
  const expiresAt = new Date(now.getTime() + paymentHoldMinutes(rules.holdMinutes) * MINUTE_MS);
  const attempt = input.payments
    ? await makePaymentLink(db, input.tenantId, booking, expiresAt, input.payments, input.signal)
    : ({ status: 'payments_unavailable' } as const);
  if (attempt.status !== 'made') return { status: attempt.status, booking };
  const { link } = attempt;
  const done = await withTenant(db, input.tenantId, async (tx): Promise<ConfirmResult> => {
    const [current] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, booking.id))
      .for('update');
    if (current?.status === 'pending_payment') {
      return { status: 'pending_payment', booking: current, already: true };
    }
    // The hold went while the link was being made (a newer hold in the chat, say): the link is
    // closed again below, and nothing is booked.
    if (current?.status !== 'held') {
      return { status: 'hold_expired', booking: current ?? booking };
    }
    const [waiting] = await tx
      .update(bookings)
      .set({
        status: 'pending_payment',
        paymentStatus: 'awaiting',
        paymentLinkId: link.id,
        paymentLinkUrl: link.short_url,
        holdExpiresAt: expiresAt,
      })
      .where(eq(bookings.id, booking.id))
      .returning();
    return { status: 'pending_payment', booking: waiting!, already: false };
  });
  if (done.status !== 'pending_payment' && input.payments) {
    await cancelLinkQuietly(db, input.tenantId, link.id, input.payments);
  }
  return done;
}

/** Until when a customer may still cancel or move a booking. */
export const changeDeadline = (booking: Pick<Booking, 'startsAt'>, rules: BookingRules) =>
  new Date(booking.startsAt.getTime() - rules.cancelDeadlineMinutes * MINUTE_MS);

/** Until when a customer's cancellation gets the advance back (§11). */
export const refundDeadline = (booking: Pick<Booking, 'startsAt'>, rules: BookingRules) =>
  new Date(booking.startsAt.getTime() - rules.refundDeadlineMinutes * MINUTE_MS);

/** A warning that cancelling keeps the advance holds this long for their answer. */
const CANCEL_WARNING_MS = 30 * MINUTE_MS;

export type CustomerCancelResult =
  | {
      status: 'cancelled' | 'already_cancelled';
      booking: Booking;
      /** Milestone 2: the advance being refunded (before the refund deadline), or kept. */
      refundPaise?: number;
      keptPaise?: number;
      /** For after the transaction: refunds to try, a link to close. */
      payments?: PaymentWork[];
    }
  // Cancelling now keeps the advance: they were told, and nothing changes until they answer.
  | { status: 'keeps_advance'; booking: Booking; advancePaise: number; refundDeadline: Date }
  | { status: 'past_deadline'; booking: Booking; deadline: Date }
  | { status: 'not_active'; booking: Booking }
  | { status: 'not_found' };

/**
 * The person cancels their own booking, up to the deadline (§2); a hold just lets go. With an
 * advance paid (milestone 2, §11): refunded in full at least `refundDeadlineMinutes` before the
 * start; later, kept — and the bot says so first: the cancellation goes ahead only once they
 * answered that warning (within half an hour), the way a yes follows a summary.
 */
export async function cancelByCustomer(
  db: Db,
  input: { tenantId: string; botId: string; chat: ToolChat; reference: string; now?: Date },
): Promise<CustomerCancelResult> {
  const now = input.now ?? new Date();
  return withTenant(db, input.tenantId, async (tx): Promise<CustomerCancelResult> => {
    const booking = await ownBooking(tx, input.botId, input.chat.contactId, input.reference);
    if (!booking) return { status: 'not_found' };
    if (booking.status === 'cancelled') return { status: 'already_cancelled', booking };
    if (booking.status === 'held') {
      const [released] = await tx
        .update(bookings)
        .set({ status: 'expired', holdExpiresAt: now })
        .where(eq(bookings.id, booking.id))
        .returning();
      return { status: 'cancelled', booking: released! };
    }
    if (
      booking.status !== 'confirmed' &&
      booking.status !== 'pending_approval' &&
      booking.status !== 'pending_payment'
    ) {
      return { status: 'not_active', booking };
    }
    const rules = await bookingRules(tx, input.botId);
    const deadline = changeDeadline(booking, rules);
    if (now > deadline) return { status: 'past_deadline', booking, deadline };
    const kept = await keptPayments(tx, booking.id);
    const paid = kept.reduce((sum, p) => sum + p.amountPaise, 0);
    const refundBy = refundDeadline(booking, rules);
    const keepsAdvance = paid > 0 && now > refundBy;
    if (keepsAdvance) {
      const warned =
        booking.cancelWarnedAt !== null &&
        now.getTime() - booking.cancelWarnedAt.getTime() < CANCEL_WARNING_MS &&
        (await answeredSince(tx, input.chat.conversationId, booking.cancelWarnedAt));
      if (!warned) {
        const [told] = await tx
          .update(bookings)
          // The database's clock, like the messages it is compared with.
          .set({ cancelWarnedAt: sql`now()` })
          .where(eq(bookings.id, booking.id))
          .returning();
        return {
          status: 'keeps_advance',
          booking: told!,
          advancePaise: paid,
          refundDeadline: refundBy,
        };
      }
    }
    const [cancelled] = await tx
      .update(bookings)
      .set({ status: 'cancelled', cancelledAt: now, cancelledBy: 'customer' })
      .where(eq(bookings.id, booking.id))
      .returning();
    const payments: PaymentWork[] = [];
    // A link not paid yet: nobody should pay it now (a payment that still comes is refunded).
    if (booking.status === 'pending_payment' && booking.paymentLinkId) {
      payments.push({ kind: 'cancel_link', linkId: booking.paymentLinkId });
    }
    if (paid > 0 && !keepsAdvance) {
      payments.push(...(await queueRefunds(tx, kept, 'customer_cancelled', now)));
    }
    const updated = await refreshPaymentStatus(tx, cancelled!);
    await notifyOwners(tx, updated, 'booking_cancelled');
    return {
      status: 'cancelled',
      booking: updated,
      ...(paid > 0 ? (keepsAdvance ? { keptPaise: paid } : { refundPaise: paid }) : {}),
      payments,
    };
  });
}

export type MoveResult =
  | { status: 'moved'; booking: Booking; old: Booking }
  | { status: 'past_deadline'; deadline: Date }
  | {
      status:
        | 'not_found'
        | 'not_active'
        // Milestone 2: waiting for its advance; paid first, it can move (the advance goes too).
        | 'payment_pending'
        | 'slot_unknown'
        | 'other_service'
        | 'same_slot'
        | 'service_unavailable'
        | 'slot_taken'
        | 'too_soon'
        | 'too_far'
        | 'outside_hours';
    };

/**
 * Moves a booking to another offered slot of the same service (§3): one transaction holds the
 * new slot and cancels the old one, so both happen or neither does. The old one is cancelled
 * first — moving 30 minutes later on the same court must not clash with itself — and if no
 * resource can take the new slot, everything rolls back. The new booking keeps the price and
 * name the customer agreed to, and needs the owner's approval again when the bot asks for it.
 * An advance already paid goes with it (milestone 2): the payment now belongs to the new
 * booking, and nothing is paid twice. One still waiting for its payment can't move until paid.
 */
export async function moveBooking(
  db: Db,
  input: {
    tenantId: string;
    botId: string;
    chat: ToolChat;
    reference: string;
    label: string;
    now?: Date;
  },
): Promise<MoveResult> {
  const now = input.now ?? new Date();
  const outcome = await withTenant(db, input.tenantId, async (tx): Promise<MoveResult> => {
    const old = await ownBooking(tx, input.botId, input.chat.contactId, input.reference);
    if (!old) return { status: 'not_found' };
    if (old.status === 'pending_payment') return { status: 'payment_pending' };
    if (old.status !== 'confirmed' && old.status !== 'pending_approval') {
      return { status: 'not_active' };
    }
    const rules = await bookingRules(tx, input.botId);
    const deadline = changeDeadline(old, rules);
    if (now > deadline) return { status: 'past_deadline', deadline };
    const offer = await offeredSlot(tx, input.chat.conversationId, input.label, now);
    if (!offer) return { status: 'slot_unknown' };
    if (offer.serviceId !== old.serviceId) return { status: 'other_service' };
    const startsAt = new Date(offer.startsAt);
    if (startsAt.getTime() === old.startsAt.getTime()) return { status: 'same_slot' };
    const clock = await botClock(tx, input.botId);
    const bookable = offeredOn(
      await bookableService(tx, input.botId, offer.serviceId, clock),
      offer.resourceIds,
    );
    if (!bookable) return { status: 'service_unavailable' };
    const [cancelled] = await tx
      .update(bookings)
      .set({ status: 'cancelled', cancelledAt: now, cancelledBy: 'customer' })
      .where(eq(bookings.id, old.id))
      .returning();
    const check = await checkStart(tx, { bookable, clock, rules, startsAt, now });
    if (check.status !== 'free') throw new MoveRefused(check.status);
    for (const resourceId of check.resourceIds) {
      const moved = await insertBooking(
        tx,
        {
          tenantId: input.tenantId,
          botId: input.botId,
          kind: 'booking',
          status: rules.approvalRequired ? 'pending_approval' : 'confirmed',
          serviceId: old.serviceId,
          serviceName: old.serviceName,
          resourceId,
          startsAt,
          endsAt: check.endsAt,
          busyUntil: check.busyUntil,
          pricePaise: old.pricePaise,
          // The advance agreed to, and paid: it goes with the booking.
          advancePaise: old.advancePaise,
          paidAt: old.paidAt,
          conversationId: old.conversationId,
          contactId: old.contactId,
          customerName: old.customerName,
          customerPhone: old.customerPhone,
          phoneVerified: old.phoneVerified,
          note: old.note,
          source: 'chat',
          movedFrom: old.id,
        },
        now,
      );
      if (moved) {
        // The payment is the new booking's now: refunds and "paid" follow it there.
        await tx
          .update(schema.bookingPayments)
          .set({ bookingId: moved.id })
          .where(eq(schema.bookingPayments.bookingId, old.id));
        const [old2] = await tx
          .update(bookings)
          .set({ cancelReason: `Moved to ${moved.reference}` })
          .where(eq(bookings.id, cancelled!.id))
          .returning();
        const movedNow = await refreshPaymentStatus(tx, moved);
        const oldNow = await refreshPaymentStatus(tx, old2!);
        // One email for the move: the new booking's, which says where it moved from.
        await notifyOwners(tx, movedNow, 'booking_new');
        return { status: 'moved', booking: movedNow, old: oldNow };
      }
    }
    throw new MoveRefused('slot_taken');
  }).catch((err: unknown) => {
    // Nothing changed: the old booking stands.
    if (err instanceof MoveRefused) return { status: err.reason };
    throw err;
  });
  return outcome;
}

/** Rolls a move back (the old booking was already cancelled in the transaction). */
class MoveRefused extends Error {
  constructor(readonly reason: 'slot_taken' | 'too_soon' | 'too_far' | 'outside_hours') {
    super(reason);
  }
}

/** This person's bookings still ahead (held, waiting or confirmed), soonest first. */
export async function myBookings(
  db: Db,
  input: { tenantId: string; botId: string; contactId: string; now?: Date },
): Promise<{ booking: Booking; resourceName: string }[]> {
  const now = input.now ?? new Date();
  return withTenant(db, input.tenantId, async (tx) => {
    const rows = await tx
      .select({ booking: bookings, resourceName: bookingResources.name })
      .from(bookings)
      .innerJoin(bookingResources, eq(bookingResources.id, bookings.resourceId))
      .where(
        and(
          eq(bookings.botId, input.botId),
          eq(bookings.contactId, input.contactId),
          eq(bookings.kind, 'booking'),
          inArray(bookings.status, BUSY),
          gt(bookings.endsAt, now),
        ),
      )
      .orderBy(asc(bookings.startsAt))
      .limit(MY_BOOKINGS_LIMIT * 2);
    return rows.filter((r) => keepsBusy(r.booking, now)).slice(0, MY_BOOKINGS_LIMIT);
  });
}

// ---- The team's side (the dashboard, §7) ----

function parse<T extends z.ZodType>(type: T, input: unknown): z.output<T> {
  const result = type.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new BookingError('invalid_input', `${where}${issue?.message ?? 'invalid input'}`);
  }
  return result.data;
}

const Instant = z.iso
  .datetime({ offset: true, message: 'a time like 2026-11-30T18:00:00+05:30' })
  .transform((value) => new Date(value));

/** POST /bookings: a booking the team takes (by phone, at the counter). */
export const TeamBookingInput = z
  .object({
    serviceId: z.uuid(),
    resourceId: z.uuid(),
    startsAt: Instant,
    customerName: z.string().trim().min(1).max(120),
    customerPhone: z
      .string()
      .trim()
      .max(32)
      .optional()
      .transform((value, ctx) => {
        if (!value) return undefined;
        const phone = normalizePhone(value);
        if (!phone) {
          ctx.addIssue({ code: 'custom', message: 'a phone number like +91 98765 43210' });
          return z.NEVER;
        }
        return phone;
      }),
    note: z.string().trim().max(500).optional(),
    /** Book outside the resource's opening hours (an extra session the owner agreed to). */
    ignoreHours: z.boolean().optional(),
  })
  .strict();

/** POST /booking-blocks: the owner closes a resource for a while. */
export const BlockInput = z
  .object({
    resourceId: z.uuid(),
    startsAt: Instant,
    endsAt: Instant,
    reason: z.string().trim().min(1).max(200),
    /** Cancel the bookings in the way (and tell each customer), instead of refusing. */
    cancelOverlapping: z.boolean().optional(),
  })
  .strict();

async function resourceName(tx: TenantTx, resourceId: string): Promise<string> {
  const [row] = await tx
    .select({ name: bookingResources.name })
    .from(bookingResources)
    .where(eq(bookingResources.id, resourceId));
  return row?.name ?? '';
}

async function viewOf(tx: TenantTx, booking: Booking): Promise<BookingView> {
  return bookingView(booking, await resourceName(tx, booking.resourceId));
}

/**
 * A confirmed booking the team made (source 'dashboard'): a booking taken by phone or at the
 * counter, so none of the chat's limits apply — no minimum notice (one for the next half hour is
 * fine), no window, no per-customer limit, and the service may be one switched off for the
 * chat. Only the opening hours are kept, unless `ignoreHours`; and never a double booking.
 */
export async function createTeamBooking(
  db: Db,
  tenantId: string,
  botId: string,
  input: unknown,
  actorUserId: string | null,
  now: Date = new Date(),
): Promise<BookingView> {
  const data = parse(TeamBookingInput, input);
  return withTenant(db, tenantId, async (tx) => {
    const clock = await botClock(tx, botId);
    const [service] = await tx
      .select()
      .from(bookingServices)
      .where(and(eq(bookingServices.id, data.serviceId), eq(bookingServices.botId, botId)));
    if (!service) throw new BookingError('not_found', 'That service was not found.');
    const [resource] = await tx
      .select({ resource: bookingResources })
      .from(bookingServiceResources)
      .innerJoin(bookingResources, eq(bookingResources.id, bookingServiceResources.resourceId))
      .where(
        and(
          eq(bookingServiceResources.serviceId, service.id),
          eq(bookingServiceResources.resourceId, data.resourceId),
        ),
      );
    if (!resource) {
      throw new BookingError('invalid_input', "resourceId: that resource doesn't do this service.");
    }
    const startsAt = data.startsAt;
    const hours = resourceHours(resource.resource) ?? clock.hours;
    if (
      !data.ignoreHours &&
      !withinHours(hours, clock.timezone, startsAt, service.durationMinutes)
    ) {
      throw new BookingError(
        'outside_hours',
        `${resource.resource.name} isn't open for all of that time. Pick another time, or book it anyway outside the hours.`,
      );
    }
    const endsAt = new Date(startsAt.getTime() + service.durationMinutes * MINUTE_MS);
    const booking = await insertBooking(
      tx,
      {
        tenantId,
        botId,
        kind: 'booking',
        status: 'confirmed',
        serviceId: service.id,
        serviceName: service.name,
        resourceId: data.resourceId,
        startsAt,
        endsAt,
        busyUntil: new Date(endsAt.getTime() + service.bufferMinutes * MINUTE_MS),
        pricePaise: service.pricePaise,
        customerName: data.customerName,
        customerPhone: data.customerPhone ?? null,
        phoneVerified: false,
        note: data.note || null,
        source: 'dashboard',
        createdBy: actorUserId,
      },
      now,
    );
    if (!booking) {
      throw new BookingError(
        'slot_taken',
        `${resource.resource.name} is already booked or blocked for part of that time.`,
      );
    }
    return bookingView(booking, resource.resource.name);
  });
}

/** Busy bookings of a resource in the way of [from, to), soonest first. */
async function bookingsInTheWay(
  tx: TenantTx,
  resourceId: string,
  from: Date,
  to: Date,
  now: Date,
): Promise<Booking[]> {
  const rows = await tx
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.resourceId, resourceId),
        eq(bookings.kind, 'booking'),
        inArray(bookings.status, BUSY),
        lt(bookings.startsAt, to),
        gt(bookings.busyUntil, from),
      ),
    )
    .orderBy(asc(bookings.startsAt))
    .for('update');
  return rows.filter((row) => keepsBusy(row, now));
}

export interface TeamChange<T> {
  result: T;
  /** Customer messages queued in the transaction: the caller hands them to the send queue. */
  sends: string[];
  /**
   * Milestone 2: refunds owed and links to close, written down in the transaction; the caller
   * tries them once it commits (settlePaymentWork), and the worker keeps trying the refunds.
   */
  payments: PaymentWork[];
}

/**
 * The owner closes a resource for a while (maintenance, rain, a holiday). Customers' bookings
 * in the way are refused with `has_bookings` (and listed) unless `cancelOverlapping`: then each
 * is cancelled, its customer told in their chat when the app allows it.
 */
export async function createBlock(
  db: Db,
  tenantId: string,
  botId: string,
  input: unknown,
  actorUserId: string | null,
  now: Date = new Date(),
): Promise<TeamChange<{ block: BookingView; cancelled: BookingView[] }>> {
  const data = parse(BlockInput, input);
  if (data.endsAt <= data.startsAt) {
    throw new BookingError('invalid_input', 'endsAt: the block must end after it starts.');
  }
  if (data.endsAt.getTime() - data.startsAt.getTime() > BLOCK_MAX_DAYS * 86_400_000) {
    throw new BookingError('invalid_input', `A block can last up to ${BLOCK_MAX_DAYS} days.`);
  }
  if (data.endsAt <= now) throw new BookingError('too_soon', 'That time has already passed.');
  return withTenant(db, tenantId, async (tx) => {
    const [resource] = await tx
      .select()
      .from(bookingResources)
      .where(and(eq(bookingResources.id, data.resourceId), eq(bookingResources.botId, botId)));
    if (!resource) throw new BookingError('not_found', 'That resource was not found.');
    const inTheWay = await bookingsInTheWay(tx, resource.id, data.startsAt, data.endsAt, now);
    if (inTheWay.length > 0 && !data.cancelOverlapping) {
      throw new BookingError(
        'has_bookings',
        `${resource.name} has ${inTheWay.length === 1 ? 'a booking' : `${inTheWay.length} bookings`} in that time. Cancel ${inTheWay.length === 1 ? 'it' : 'them'} with the block, or pick another time.`,
        inTheWay.map((b) => bookingView(b, resource.name)),
      );
    }
    const sends: string[] = [];
    const payments: PaymentWork[] = [];
    const cancelled: BookingView[] = [];
    for (const booking of inTheWay) {
      const done = await cancelInTx(tx, booking, { reason: data.reason, now });
      sends.push(...done.sends);
      payments.push(...done.payments);
      cancelled.push(bookingView(done.booking, resource.name));
    }
    const block = await insertBooking(
      tx,
      {
        tenantId,
        botId,
        kind: 'block',
        status: 'confirmed',
        resourceId: resource.id,
        startsAt: data.startsAt,
        endsAt: data.endsAt,
        busyUntil: data.endsAt,
        blockReason: data.reason,
        source: 'dashboard',
        createdBy: actorUserId,
      },
      now,
    );
    if (!block) {
      throw new BookingError(
        'slot_taken',
        `${resource.name} is already blocked, or was just booked, for part of that time.`,
      );
    }
    return { result: { block: bookingView(block, resource.name), cancelled }, sends, payments };
  });
}

/** A booking of this bot, locked for a change by the team. */
async function teamBooking(tx: TenantTx, botId: string, bookingId: string): Promise<Booking> {
  const [row] = await tx
    .select()
    .from(bookings)
    .where(and(eq(bookings.id, bookingId), eq(bookings.botId, botId)))
    .for('update');
  if (!row) throw new BookingError('not_found', 'That booking was not found.');
  return row;
}

/**
 * Cancels inside a transaction and, for a booking still ahead, tells its customer. An advance it
 * had paid is refunded in full (§11: the team cancelling or declining, a block, the clock — never
 * the customer's own late cancellation); a link it was waiting on is closed.
 */
async function cancelInTx(
  tx: TenantTx,
  booking: Booking,
  input: {
    reason?: string;
    now: Date;
    by?: 'team' | 'system';
    notice?: { kind: 'declined' } | { kind: 'cancelled' };
  },
): Promise<{ booking: Booking; sends: string[]; payments: PaymentWork[] }> {
  const reason = input.reason?.trim().slice(0, 300) || null;
  const wasBooked =
    booking.status === 'confirmed' ||
    booking.status === 'pending_approval' ||
    booking.status === 'pending_payment';
  const [cancelled] = await tx
    .update(bookings)
    .set({
      status: 'cancelled',
      cancelledAt: input.now,
      cancelledBy: input.by ?? 'team',
      cancelReason: reason,
    })
    .where(eq(bookings.id, booking.id))
    .returning();
  const payments: PaymentWork[] = [];
  if (booking.status === 'pending_payment' && booking.paymentLinkId) {
    payments.push({ kind: 'cancel_link', linkId: booking.paymentLinkId });
  }
  const kept = booking.kind === 'booking' ? await keptPayments(tx, booking.id) : [];
  const refundPaise = kept.reduce((sum, p) => sum + p.amountPaise, 0);
  payments.push(...(await queueRefunds(tx, kept, 'team_cancelled', input.now)));
  const current = await refreshPaymentStatus(tx, cancelled!);
  // Nothing to tell about a block, a hold, or a booking that is already over.
  if (booking.kind !== 'booking' || !wasBooked || booking.endsAt <= input.now) {
    return { booking: current, sends: [], payments };
  }
  const refund = refundPaise ? { refundPaise } : {};
  const notice: CustomerNotice =
    input.notice?.kind === 'declined'
      ? { kind: 'declined', ...refund }
      : { kind: 'cancelled', ...(reason ? { reason } : {}), ...refund };
  const told = await tellCustomer(tx, current, notice);
  return { booking: told.booking, sends: told.messageId ? [told.messageId] : [], payments };
}

/** The team cancels a booking (the customer is told) or lifts a block. Twice is fine. */
export async function cancelByTeam(
  db: Db,
  tenantId: string,
  botId: string,
  bookingId: string,
  input: { reason?: string },
  now: Date = new Date(),
): Promise<TeamChange<BookingView>> {
  return withTenant(db, tenantId, async (tx) => {
    const booking = await teamBooking(tx, botId, bookingId);
    if (booking.status === 'cancelled') {
      return { result: await viewOf(tx, booking), sends: [], payments: [] };
    }
    if (!(BUSY as string[]).includes(booking.status)) {
      throw new BookingError(
        'invalid_input',
        `It is ${booking.status.replace('_', ' ')} already: there is nothing to cancel.`,
      );
    }
    const done = await cancelInTx(tx, booking, {
      ...(input.reason ? { reason: input.reason } : {}),
      now,
    });
    return { result: await viewOf(tx, done.booking), sends: done.sends, payments: done.payments };
  });
}

/**
 * The owner accepts a booking that was waiting for approval; the customer is told. With an
 * advance not paid yet (milestone 2, §12), accepting sends the payment link instead: it lives
 * until the start minus the minimum notice (at most a day, at least Razorpay's minimum), and the
 * booking waits for the payment.
 */
export async function approveBooking(
  db: Db,
  tenantId: string,
  botId: string,
  bookingId: string,
  payments: PaymentServices = {},
  now: Date = new Date(),
): Promise<TeamChange<BookingView>> {
  const first = await withTenant(
    db,
    tenantId,
    async (tx): Promise<TeamChange<BookingView> | { booking: Booking; rules: BookingRules }> => {
      const booking = await teamBooking(tx, botId, bookingId);
      // A second tap, or someone else was quicker: it is done (or waiting for its payment).
      if (
        (booking.status === 'confirmed' || booking.status === 'pending_payment') &&
        booking.kind === 'booking'
      ) {
        return { result: await viewOf(tx, booking), sends: [], payments: [] };
      }
      if (booking.status !== 'pending_approval') {
        throw new BookingError('invalid_input', "This booking isn't waiting for approval.");
      }
      const paid = (await keptPayments(tx, booking.id)).length > 0;
      if (booking.advancePaise > 0 && !paid) {
        return { booking, rules: await bookingRules(tx, botId) };
      }
      const [approved] = await tx
        .update(bookings)
        .set({ status: 'confirmed' })
        .where(eq(bookings.id, booking.id))
        .returning();
      const told = await tellCustomer(tx, approved!, { kind: 'approved' });
      return {
        result: await viewOf(tx, told.booking),
        sends: told.messageId ? [told.messageId] : [],
        payments: [],
      };
    },
  );
  if ('result' in first) return first;
  const { booking, rules } = first;
  const minimum = now.getTime() + paymentHoldMinutes(rules.holdMinutes) * MINUTE_MS;
  const latest = booking.startsAt.getTime() - rules.minNoticeMinutes * MINUTE_MS;
  const expiresAt = new Date(
    Math.max(minimum, Math.min(latest, now.getTime() + APPROVED_LINK_MAX_MS)),
  );
  const attempt = await makePaymentLink(db, tenantId, booking, expiresAt, payments);
  if (attempt.status === 'payments_unavailable') {
    throw new BookingError(
      'payments_unavailable',
      'This booking takes an advance, but no Razorpay account is connected (or Razorpay refused its keys). Connect it under Payments on the bot’s Bookings tab, then approve again.',
    );
  }
  if (attempt.status === 'payment_failed') throw attempt.error;
  const { link } = attempt;
  const done = await withTenant(db, tenantId, async (tx) => {
    const current = await teamBooking(tx, botId, bookingId);
    // Declined (or approved) by someone else meanwhile: the link is closed again below.
    if (current.status !== 'pending_approval') {
      return { result: await viewOf(tx, current), sends: [], payments: [], made: false };
    }
    const [waiting] = await tx
      .update(bookings)
      .set({
        status: 'pending_payment',
        paymentStatus: 'awaiting',
        paymentLinkId: link.id,
        paymentLinkUrl: link.short_url,
        holdExpiresAt: expiresAt,
      })
      .where(eq(bookings.id, booking.id))
      .returning();
    const told = await tellCustomer(tx, waiting!, { kind: 'approved' });
    return {
      result: await viewOf(tx, told.booking),
      sends: told.messageId ? [told.messageId] : [],
      payments: [],
      made: true,
    };
  });
  const { made, ...change } = done;
  if (!made) await cancelLinkQuietly(db, tenantId, link.id, payments);
  return change;
}

/** The owner turns a waiting booking down; the customer is told (and refunded, if it paid). */
export async function declineBooking(
  db: Db,
  tenantId: string,
  botId: string,
  bookingId: string,
  now: Date = new Date(),
): Promise<TeamChange<BookingView>> {
  return withTenant(db, tenantId, async (tx) => {
    const booking = await teamBooking(tx, botId, bookingId);
    if (booking.status === 'cancelled') {
      return { result: await viewOf(tx, booking), sends: [], payments: [] };
    }
    if (booking.status !== 'pending_approval') {
      throw new BookingError('invalid_input', "This booking isn't waiting for approval.");
    }
    const done = await cancelInTx(tx, booking, {
      reason: 'Declined',
      now,
      notice: { kind: 'declined' },
    });
    return { result: await viewOf(tx, done.booking), sends: done.sends, payments: done.payments };
  });
}

/** One booking of this bot, as the dashboard shows it (after a refund was tried, say). */
export async function getBooking(
  db: Db,
  tenantId: string,
  botId: string,
  bookingId: string,
): Promise<BookingView> {
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(bookings)
      .where(and(eq(bookings.id, bookingId), eq(bookings.botId, botId)));
    if (!row) throw new BookingError('not_found', 'That booking was not found.');
    return viewOf(tx, row);
  });
}

/**
 * The team gives back what is left of a booking's advance (§14: owners and admins): a payment
 * the business kept, or a refund that failed, tried again. Refunded through Razorpay at once
 * when it answers (settlePaymentWork), else by the worker.
 */
export async function refundBooking(
  db: Db,
  tenantId: string,
  botId: string,
  bookingId: string,
  now: Date = new Date(),
): Promise<TeamChange<BookingView>> {
  return withTenant(db, tenantId, async (tx) => {
    const booking = await teamBooking(tx, botId, bookingId);
    const kept = await keptPayments(tx, booking.id);
    const owed = (await owedRefunds(tx, booking.id)).filter((p) => p.status === 'refund_failed');
    if (kept.length === 0 && owed.length === 0) {
      throw new BookingError(
        'nothing_to_refund',
        booking.paymentStatus === 'refund_pending'
          ? 'Its refund is already on its way through Razorpay.'
          : 'Nothing of its advance is left to refund.',
      );
    }
    const payments = await queueRefunds(tx, [...kept, ...owed], 'manual', now);
    // A failed refund tried again keeps the reason it had; a kept payment is the team's call.
    for (const payment of owed) {
      await tx
        .update(schema.bookingPayments)
        .set({ refundReason: payment.refundReason ?? 'manual' })
        .where(eq(schema.bookingPayments.id, payment.id));
    }
    const updated = await refreshPaymentStatus(tx, booking);
    return { result: await viewOf(tx, updated), sends: [], payments };
  });
}

// ---- The worker's minute job (sweep.ts) ----

/** A hold whose time has passed: expired, so it no longer shows as held. */
export async function expireHold(
  db: Db,
  tenantId: string,
  bookingId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const expired = await withTenant(db, tenantId, (tx) =>
    tx
      .update(bookings)
      .set({ status: 'expired' })
      .where(
        and(
          eq(bookings.id, bookingId),
          eq(bookings.status, 'held'),
          lte(bookings.holdExpiresAt, now),
        ),
      )
      .returning({ id: bookings.id }),
  );
  return expired.length > 0;
}

/**
 * Nobody approved it by its start minus the bot's minimum notice (§3): declined by the system,
 * and the customer told.
 */
export async function declineUnhandled(
  db: Db,
  tenantId: string,
  bookingId: string,
  now: Date = new Date(),
): Promise<{ declined: boolean; sends: string[] }> {
  return withTenant(db, tenantId, async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(and(eq(bookings.id, bookingId), eq(bookings.status, 'pending_approval')))
      .for('update');
    if (!booking) return { declined: false, sends: [] };
    const rules = await bookingRules(tx, booking.botId);
    if (booking.startsAt.getTime() - rules.minNoticeMinutes * MINUTE_MS > now.getTime()) {
      return { declined: false, sends: [] };
    }
    const done = await cancelInTx(tx, booking, {
      reason: 'Not approved in time',
      now,
      by: 'system',
      notice: { kind: 'declined' },
    });
    return { declined: true, sends: done.sends };
  });
}

/** Slot labels whose 15 minutes have all passed: the chat's row goes. */
export async function clearOldOffers(db: Db, tenantId: string, now: Date = new Date()) {
  const removed = await withTenant(db, tenantId, (tx) =>
    tx
      .delete(schema.bookingSlotOffers)
      .where(lte(schema.bookingSlotOffers.expiresAt, now))
      .returning({ id: schema.bookingSlotOffers.id }),
  );
  return removed.length;
}

/** After it started, the team marks what happened: it took place, or nobody came. */
export async function markBookingStatus(
  db: Db,
  tenantId: string,
  botId: string,
  bookingId: string,
  status: 'completed' | 'no_show',
  now: Date = new Date(),
): Promise<BookingView> {
  return withTenant(db, tenantId, async (tx) => {
    const booking = await teamBooking(tx, botId, bookingId);
    if (
      booking.kind !== 'booking' ||
      !['confirmed', 'completed', 'no_show'].includes(booking.status)
    ) {
      throw new BookingError('invalid_input', 'Only a confirmed booking can be marked.');
    }
    if (booking.startsAt > now) {
      throw new BookingError('too_soon', 'You can mark it once it has started.');
    }
    if (booking.status === status) return viewOf(tx, booking);
    const [marked] = await tx
      .update(bookings)
      .set({ status })
      .where(eq(bookings.id, booking.id))
      .returning();
    // A no-show keeps the advance (§11); marked as taking place after all, it is paid again.
    return viewOf(tx, await refreshPaymentStatus(tx, marked!));
  });
}

/**
 * The calendar: a bot's bookings and blocks overlapping [from, to), soonest first. Holds that
 * ran out are left out — unless money moved on one (a payment that came late and was refunded,
 * milestone 2): the team must be able to see it. Everything else is in, cancelled ones too.
 */
export async function listBookings(
  db: Db,
  tenantId: string,
  botId: string,
  range: { from: Date; to: Date },
): Promise<BookingView[]> {
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select({ booking: bookings, resourceName: bookingResources.name })
      .from(bookings)
      .innerJoin(bookingResources, eq(bookingResources.id, bookings.resourceId))
      .where(
        and(
          eq(bookings.botId, botId),
          or(ne(bookings.status, 'expired'), ne(bookings.paymentStatus, 'none')),
          lt(bookings.startsAt, range.to),
          gt(bookings.endsAt, range.from),
        ),
      )
      .orderBy(asc(bookings.startsAt), asc(bookingResources.name), asc(bookings.id))
      .limit(5_000);
    // How each reminder's message did (§15): a failed WhatsApp template shows as not delivered.
    const deliveries = await reminderDeliveries(
      tx,
      rows.map((r) => r.booking),
    );
    return rows.map((r) => bookingView(r.booking, r.resourceName, deliveries));
  });
}

/** Start and end of a business day range (dates, both included), as instants. */
export async function bookingDayRange(
  db: Db,
  tenantId: string,
  botId: string,
  from: string,
  to: string,
): Promise<{ from: Date; to: Date; timezone: string }> {
  return withTenant(db, tenantId, async (tx) => {
    const { timezone } = await botClock(tx, botId);
    return {
      from: instantOf(from, 0, timezone),
      to: instantOf(addDays(to, 1), 0, timezone),
      timezone,
    };
  });
}

/** The bot's time zone and today's date on its clock. */
export async function bookingToday(
  db: Db,
  tenantId: string,
  botId: string,
  now: Date = new Date(),
): Promise<{ today: string; timezone: string }> {
  return withTenant(db, tenantId, async (tx) => {
    const { timezone } = await botClock(tx, botId);
    return { today: localTime(now, timezone).date, timezone };
  });
}

/**
 * Free starts on one date, per resource, for the team's "add booking": no minimum notice and no
 * window (a booking taken by phone), but nothing that has already started.
 */
export async function teamSlots(
  db: Db,
  tenantId: string,
  botId: string,
  serviceId: string,
  date: string,
  now: Date = new Date(),
): Promise<{ resourceId: string; startsAt: Date; endsAt: Date }[]> {
  return withTenant(db, tenantId, async (tx) => {
    const clock = await botClock(tx, botId);
    // The team may book a service switched off for the chat (a phone-only one).
    const bookable = await bookableService(tx, botId, serviceId, clock, { team: true });
    if (!bookable) throw new BookingError('not_found', 'That service was not found.');
    const slots = freeSlotsByResource({
      now,
      timeZone: clock.timezone,
      service: bookable.service,
      resources: bookable.resources,
      from: date,
      to: date,
      minNoticeMinutes: 0,
      windowDays: null,
      busy: await busyForDates(tx, bookable, clock.timezone, date, date),
    });
    return slots.map((s) => ({ resourceId: s.resourceId, startsAt: s.startsAt, endsAt: s.endsAt }));
  });
}
