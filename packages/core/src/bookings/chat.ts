import { schema, withTenant, type TenantTx } from '@replyo/db';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { formatRupees } from '../skills/csv-table.js';
import { addDays } from '../skills/hours.js';
import { verifiedCustomer } from '../skills/orders/tools.js';
import { defineCoreTool, type CoreToolContext } from '../skills/tool.js';
import { freeSlots, partOfDay } from './availability.js';
import {
  bookableService,
  busyForDates,
  cancelByCustomer,
  changeDeadline,
  confirmHold,
  holdSlot,
  moveBooking,
  myBookings,
  refundDeadline,
  serviceAdvance,
  type Bookable,
} from './bookings.js';
import { offerSlots } from './offers.js';
import { paymentsReady } from './payment-account.js';
import { paymentServicesOf, settlePaymentWork } from './payment-links.js';
import { bookingRules } from './setup.js';
import { dayLabel, daysBetween, localTime, momentText, timeRange } from './time.js';

const { bookingServices, bots } = schema;

/**
 * The chat's booking tools (docs/BOOKINGS.md §6), offered to bots with the `bookings` skill. The
 * AI understands ("kal shaam 6 baje" → a date and a time of day); code decides: which slots are
 * free, which resource takes a booking, the limits, and the texts the person says yes to. The
 * tools act for the person in this chat only — the contact the app vouched for, as the order
 * tools do (D-082) — so nobody can see, cancel or move anyone else's booking.
 */

/** Slots shown per search, and the days one search looks at. */
const SLOTS_SHOWN = 8;
const SEARCH_DAYS = 7;
/** With nothing free, how much further to look for the next day that has something. */
const LOOK_AHEAD_DAYS = 14;

/** Searching and listing; and holding, confirming, cancelling, moving (pranks stop here). */
const LOOKUPS = { group: 'booking_lookup', perHour: 40 } as const;
const CHANGES = { group: 'booking_change', perHour: 20 } as const;

const NOT_IN_CHAT = { status: 'unavailable', details: 'Bookings can only be made in a real chat.' };

const DateText = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date like 2026-11-30')
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), 'a real date');
const Reference = z.string().trim().min(4).max(20);
const Label = z
  .string()
  .trim()
  .regex(/^S\d{1,3}$/i, 'a slot label like S3, from find_booking_slots');

const priceText = (paise: number) => (paise > 0 ? formatRupees(paise) : 'free');

/** Words only, lower-case: "5-A-Side Match!" → "5 a side match". */
const normal = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The one name that matches what the person said best; none when it's unclear. */
function bestMatch<T>(items: readonly T[], nameOf: (item: T) => string, query: string): T[] {
  const q = normal(query);
  const exact = items.filter((item) => normal(nameOf(item)) === q);
  if (exact.length > 0) return exact;
  const words = q.split(' ').filter((w) => w.length > 1);
  const scored = items
    .map((item) => {
      const name = normal(nameOf(item));
      const score =
        q && (name.includes(q) || q.includes(name))
          ? words.length + 1
          : words.filter((w) => name.includes(w)).length;
      return { item, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  return scored.filter((x) => x.score === top).map((x) => x.item);
}

/** The bot's services that can be booked now (active, with an active resource). */
async function liveServices(tx: TenantTx, ctx: CoreToolContext): Promise<Bookable[]> {
  const rows = await tx
    .select({ id: bookingServices.id })
    .from(bookingServices)
    .where(
      and(
        eq(bookingServices.botId, ctx.botId),
        eq(bookingServices.active, true),
        isNull(bookingServices.archivedAt),
      ),
    )
    .orderBy(asc(bookingServices.createdAt), asc(bookingServices.id));
  const clock = { timezone: ctx.settings.timezone, hours: ctx.settings.hours };
  const found: Bookable[] = [];
  for (const { id } of rows) {
    const bookable = await bookableService(tx, ctx.botId, id, clock);
    if (bookable && bookable.resources.length > 0) found.push(bookable);
  }
  return found;
}

const serviceFacts = (b: Bookable) => {
  const advance = serviceAdvance(b);
  return {
    name: b.service.name,
    ...(b.service.description ? { about: b.service.description } : {}),
    duration_minutes: b.service.durationMinutes,
    price: priceText(b.service.pricePaise),
    // Milestone 2 (§11): paid online to confirm; the link comes after their yes.
    ...(advance > 0 ? { advance_to_pay_online: formatRupees(advance) } : {}),
  };
};

/** A Razorpay call from a tool must leave room in the tool's own 5 seconds. */
const PAYMENT_TIMEOUT_MS = 4_000;

/** Refunds and closed links after a customer's change: tried now, in the background (the worker keeps at it). */
function settleLater(ctx: CoreToolContext, work: Parameters<typeof settlePaymentWork>[2]) {
  if (work.length === 0) return;
  void settlePaymentWork(
    ctx.db,
    ctx.tenantId,
    work,
    paymentServicesOf(ctx.services, { timeoutMs: PAYMENT_TIMEOUT_MS }),
  ).catch(() => {
    // Written down already: the worker's minute check tries again.
  });
}

/** How the business can be reached, for what can't be done in the chat. */
async function reachThem(ctx: CoreToolContext): Promise<string> {
  const [bot] = await withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx
      .select({ contact: bots.fallbackContact, skills: bots.skills })
      .from(bots)
      .where(eq(bots.id, ctx.botId)),
  );
  if (bot?.contact) return `Give them the business's contact to sort it out: ${bot.contact}.`;
  return bot?.skills.handoff === true
    ? 'Offer a person from the team.'
    : 'Say the business will need to sort it out.';
}

const earlier = (a: string, b: string) => (a < b ? a : b);

export const findBookingSlotsTool = defineCoreTool({
  name: 'find_booking_slots',
  description:
    'Free slots for a booking (an appointment, a court, a table), from the business’s own ' +
    'calendar. `service` as the person named it (leave it out if they didn’t: with several ' +
    'services you get the list to ask from); `date_from` as YYYY-MM-DD, and `date_to` for a ' +
    'range of up to 7 days; `time_of_day` if they said morning, afternoon or evening; ' +
    '`resource` only if they asked for one (a court, a person). Returns up to 8 slots, each with ' +
    'a label (S1, S2…), its day, time and price. Only these are free: never offer another time.',
  input: z.object({
    service: z.string().trim().min(1).max(80).optional(),
    date_from: DateText,
    date_to: DateText.optional(),
    time_of_day: z.enum(['morning', 'afternoon', 'evening', 'any']).optional(),
    resource: z.string().trim().min(1).max(80).optional(),
  }),
  skills: ['bookings'],
  limit: LOOKUPS,
  run: async (input, ctx) => {
    const chat = ctx.session;
    if (!chat) return NOT_IN_CHAT;
    const timezone = ctx.settings.timezone;
    return withTenant(ctx.db, ctx.tenantId, async (tx) => {
      const rules = await bookingRules(tx, ctx.botId);
      const services = await liveServices(tx, ctx);
      if (services.length === 0) {
        return {
          status: 'not_set_up',
          details: "This business isn't taking bookings here yet. Say so, and how to reach them.",
        };
      }
      const matches = input.service
        ? bestMatch(services, (s) => s.service.name, input.service)
        : services.length === 1
          ? services
          : [];
      if (matches.length !== 1) {
        return {
          status: 'choose_service',
          services: services.map(serviceFacts),
          details: input.service
            ? `Nothing clearly matches "${input.service.slice(0, 80)}". Ask which of these they want (only these can be booked), then search again with its name.`
            : 'Ask which of these they want, then search again with its name.',
        };
      }
      const picked = matches[0]!;
      // An advance is paid online (§11): not while the business has no Razorpay connected.
      if (serviceAdvance(picked) > 0 && !(await paymentsReady(tx))) {
        return {
          status: 'payments_unavailable',
          details: `${picked.service.name} takes an advance paid online, which can't be taken right now, so it can't be booked here. ${await reachThem(ctx)}`,
        };
      }
      let resources = picked.resources;
      if (input.resource) {
        resources = bestMatch(picked.resources, (r) => r.name, input.resource);
        if (resources.length === 0) {
          return {
            status: 'no_such_resource',
            resources: picked.resources.map((r) => r.name),
            details: `None of these is called "${input.resource.slice(0, 80)}". Ask which one they meant, or search without one.`,
          };
        }
      }
      if (resources.every((r) => !r.hours)) {
        return {
          status: 'not_set_up',
          details:
            "No opening hours are set for this yet, so it can't be booked here. Say so, and how to reach them.",
        };
      }
      const today = localTime(ctx.now, timezone).date;
      const lastDay = addDays(today, rules.windowDays - 1);
      const from = input.date_from < today ? today : input.date_from;
      if (from > lastDay) {
        return {
          status: 'too_far',
          last_day: lastDay,
          details: `Bookings open ${rules.windowDays} days ahead: the last day that can be booked now is ${dayLabel('en', lastDay)}.`,
        };
      }
      let to = input.date_to && input.date_to >= from ? input.date_to : from;
      if (daysBetween(from, to) >= SEARCH_DAYS) to = addDays(from, SEARCH_DAYS - 1);
      if (to > lastDay) to = lastDay;
      const part = input.time_of_day ?? 'any';
      const bookable = { service: picked.service, resources };
      const search = async (a: string, b: string) =>
        freeSlots({
          now: ctx.now,
          timeZone: timezone,
          service: picked.service,
          resources,
          from: a,
          to: b,
          minNoticeMinutes: rules.minNoticeMinutes,
          windowDays: rules.windowDays,
          busy: await busyForDates(tx, bookable, timezone, a, b),
        }).filter((slot) => part === 'any' || partOfDay(slot.minutes) === part);
      const service = serviceFacts(picked);
      const slots = (await search(from, to)).slice(0, SLOTS_SHOWN);
      if (slots.length === 0) {
        const later =
          to < lastDay
            ? (await search(addDays(to, 1), earlier(addDays(to, LOOK_AHEAD_DAYS), lastDay)))[0]
            : undefined;
        return {
          status: 'none',
          service,
          details: `Nothing free ${from === to ? `on ${dayLabel('en', from)}` : `from ${dayLabel('en', from)} to ${dayLabel('en', to)}`}${part === 'any' ? '' : ` in the ${part}`}. Never offer a time that isn't listed.`,
          ...(later
            ? { next_free_day: later.date, next_free_day_name: dayLabel('en', later.date) }
            : {}),
        };
      }
      const labels = await offerSlots(tx, {
        tenantId: ctx.tenantId,
        conversationId: chat.conversationId,
        serviceId: picked.service.id,
        slots: slots.map((slot) => ({ startsAt: slot.startsAt, resourceIds: slot.resourceIds })),
        now: ctx.now,
      });
      return {
        status: 'ok',
        service,
        timezone,
        slots: slots.map((slot, i) => ({
          label: labels[i],
          date: slot.date,
          day: dayLabel('en', slot.date),
          time: timeRange('en', slot.minutes, slot.minutes + picked.service.durationMinutes),
          price: service.price,
        })),
        details:
          'Offer only these slots, by day and time, with their labels. When they pick one, call hold_booking_slot with its label.',
      };
    });
  },
});

const HOLD_NOTES: Record<string, string> = {
  slot_unknown:
    'That label is old or was never shown in this chat: search again with find_booking_slots.',
  service_unavailable: "That service can't be booked any more: search again.",
  slot_taken: 'Someone else just took that slot: search again and offer the free ones.',
  too_soon: 'That slot starts too soon now: search again.',
  too_far: 'That slot is too far ahead: search again.',
  outside_hours: "That time isn't open any more: search again.",
};

export const holdBookingSlotTool = defineCoreTool({
  name: 'hold_booking_slot',
  description:
    'Holds the slot the person picked, by its label from find_booking_slots ("S3"), for a few ' +
    'minutes while they confirm. `name` and `phone` only if they gave them for this booking ' +
    '(booking for someone else is fine). A summary with the time, the price and "Reply YES to ' +
    'confirm" is added under your reply for you.',
  input: z.object({
    slot: Label,
    name: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(6).max(32).optional(),
  }),
  skills: ['bookings'],
  limit: CHANGES,
  run: async (input, ctx) => {
    if (!ctx.session) return NOT_IN_CHAT;
    const verifiedPhone = verifiedCustomer(ctx)?.phoneE164;
    const result = await holdSlot(ctx.db, {
      tenantId: ctx.tenantId,
      botId: ctx.botId,
      chat: ctx.session,
      label: input.slot,
      ...(input.name ? { name: input.name } : {}),
      ...(input.phone ? { phone: input.phone } : {}),
      ...(verifiedPhone ? { verifiedPhone } : {}),
      now: ctx.now,
    });
    if (result.status === 'held') {
      (ctx.effects.bookings ??= []).push({ kind: 'held', bookingId: result.booking.id });
      return {
        status: 'held',
        reference: result.booking.reference,
        held_minutes: result.holdMinutes,
        details: `Held for ${result.holdMinutes} minutes. The summary and "Reply YES to confirm" are added under your reply for you: don't repeat the time or the price, just ask them to check it.`,
      };
    }
    if (result.status === 'too_many_bookings') {
      return {
        status: 'too_many_bookings',
        details: `They already have ${result.max} booking${result.max === 1 ? '' : 's'} coming up, the most one chat may have. They can cancel one first (list_my_bookings).`,
      };
    }
    if (result.status === 'payments_unavailable') {
      return {
        status: 'payments_unavailable',
        details: `It takes an advance paid online, which can't be taken right now, so it can't be booked here. ${await reachThem(ctx)}`,
      };
    }
    return { status: result.status, details: HOLD_NOTES[result.status] };
  },
});

export const confirmBookingTool = defineCoreTool({
  name: 'confirm_booking',
  description:
    'Confirms a held booking by its reference (BK-…), only after the person said yes to its ' +
    'summary. Depending on the business it is then booked, waits for the business to approve ' +
    'it, or waits for an advance paid online; the confirmation (or the payment link) is added ' +
    'under your reply for you.',
  input: z.object({ reference: Reference }),
  skills: ['bookings'],
  limit: CHANGES,
  run: async (input, ctx) => {
    if (!ctx.session) return NOT_IN_CHAT;
    const result = await confirmHold(ctx.db, {
      tenantId: ctx.tenantId,
      botId: ctx.botId,
      chat: ctx.session,
      reference: input.reference,
      now: ctx.now,
      payments: paymentServicesOf(ctx.services, { timeoutMs: PAYMENT_TIMEOUT_MS }),
      signal: ctx.signal,
    });
    switch (result.status) {
      case 'pending_payment':
        // The link again, under the reply, when they ask twice: it is code's text, not the AI's.
        (ctx.effects.bookings ??= []).push({ kind: 'confirmed', bookingId: result.booking.id });
        return {
          status: result.already ? 'already_waiting_for_payment' : 'waiting_for_payment',
          reference: result.booking.reference,
          details:
            'The payment link for the advance, and until when the slot is held, are added under your reply for you: never write a link yourself. It is booked once they pay.',
        };
      case 'confirmed':
      case 'pending_approval':
        if (!result.already) {
          (ctx.effects.bookings ??= []).push({ kind: 'confirmed', bookingId: result.booking.id });
        }
        return {
          status: result.already ? `already_${result.status}` : result.status,
          reference: result.booking.reference,
          details: result.already
            ? `It was already ${result.status === 'confirmed' ? 'confirmed' : 'sent for approval'}: say so.`
            : 'Done. The confirmation is added under your reply: thank them, briefly.',
        };
      case 'payments_unavailable':
        return {
          status: 'payments_unavailable',
          details: `It takes an advance paid online, which can't be taken right now. ${await reachThem(ctx)}`,
        };
      case 'payment_failed':
        return {
          status: 'payment_link_failed',
          details:
            'The payment link could not be made just now; the slot is still held. Ask them to say yes again in a minute.',
        };
      case 'waiting_for_yes':
        return {
          status: 'waiting_for_yes',
          details: 'They have not answered the summary yet: wait for their yes.',
        };
      case 'hold_expired':
        return {
          status: 'hold_expired',
          details: 'The hold ran out before they confirmed: search again and offer the free slots.',
        };
      case 'not_active':
        return {
          status: 'not_held',
          details: `That booking is ${result.booking.status.replace('_', ' ')}, not held: list their bookings to check.`,
        };
      default:
        return {
          status: 'not_found',
          details: 'No held booking with that reference in this chat.',
        };
    }
  },
});

const ADVANCE_WORDS: Record<string, string> = {
  awaiting: 'not paid yet',
  paid: 'paid',
  refund_pending: 'being refunded',
  refunded: 'refunded',
  refund_failed: 'paid; its refund is with the business',
  kept: 'kept by the business',
};

const STATUS_WORDS: Record<string, string> = {
  held: 'held, not confirmed yet',
  pending_payment: 'waiting for the advance to be paid online',
  pending_approval: 'waiting for the business to approve it',
  confirmed: 'confirmed',
};

export const listMyBookingsTool = defineCoreTool({
  name: 'list_my_bookings',
  description:
    'The person’s own upcoming bookings: references, days, times, and whether each is ' +
    'confirmed, waiting for approval or only held. Use it when they ask about a booking, or ' +
    'want to cancel or move one, without giving its reference.',
  input: z.object({}),
  skills: ['bookings'],
  limit: LOOKUPS,
  run: async (_input, ctx) => {
    if (!ctx.session) return NOT_IN_CHAT;
    const rows = await myBookings(ctx.db, {
      tenantId: ctx.tenantId,
      botId: ctx.botId,
      contactId: ctx.session.contactId,
      now: ctx.now,
    });
    const rules = await withTenant(ctx.db, ctx.tenantId, (tx) => bookingRules(tx, ctx.botId));
    const timezone = ctx.settings.timezone;
    return {
      bookings: rows.map(({ booking, resourceName }) => {
        const start = localTime(booking.startsAt, timezone);
        const end = localTime(booking.endsAt, timezone);
        const deadline = changeDeadline(booking, rules);
        return {
          reference: booking.reference,
          service: booking.serviceName,
          day: dayLabel('en', start.date),
          time: timeRange('en', start.minutes, end.minutes),
          with: resourceName,
          status: STATUS_WORDS[booking.status] ?? booking.status,
          ...(booking.status === 'held'
            ? {}
            : deadline > ctx.now
              ? { can_change_until: momentText('en', deadline, timezone) }
              : { can_change_until: 'no longer: it starts too soon' }),
          // Milestone 2: what they paid, or the link still to pay (code's own address).
          ...(booking.advancePaise > 0
            ? {
                advance: `${formatRupees(booking.advancePaise)}, ${ADVANCE_WORDS[booking.paymentStatus] ?? 'not paid'}`,
                ...(booking.status === 'pending_payment' && booking.paymentLinkUrl
                  ? {
                      payment_link: booking.paymentLinkUrl,
                      pay_by: momentText('en', booking.holdExpiresAt ?? booking.startsAt, timezone),
                    }
                  : {}),
                ...(booking.paymentStatus === 'paid' && refundDeadline(booking, rules) > ctx.now
                  ? {
                      refunded_if_cancelled_by: momentText(
                        'en',
                        refundDeadline(booking, rules),
                        timezone,
                      ),
                    }
                  : {}),
              }
            : {}),
        };
      }),
      details: rows.length > 0 ? 'Their bookings still ahead.' : 'They have no bookings coming up.',
    };
  },
});

export const cancelMyBookingTool = defineCoreTool({
  name: 'cancel_my_booking',
  description:
    'Cancels one of the person’s own bookings by its reference, once they clearly asked to. ' +
    'Too close to its start it can’t be done here: the result then says how to reach the ' +
    'business. When cancelling would keep an advance they paid, it first says so (added under ' +
    'your reply) and cancels only when called again after they said yes to that.',
  input: z.object({ reference: Reference }),
  skills: ['bookings'],
  limit: CHANGES,
  run: async (input, ctx) => {
    if (!ctx.session) return NOT_IN_CHAT;
    const result = await cancelByCustomer(ctx.db, {
      tenantId: ctx.tenantId,
      botId: ctx.botId,
      chat: ctx.session,
      reference: input.reference,
      now: ctx.now,
    });
    switch (result.status) {
      case 'cancelled': {
        settleLater(ctx, result.payments ?? []);
        const money = result.refundPaise !== undefined || result.keptPaise !== undefined;
        // What happens to the advance is code's own text, under the reply (§11).
        if (money) {
          (ctx.effects.bookings ??= []).push({ kind: 'cancelled', bookingId: result.booking.id });
        }
        return {
          status: 'cancelled',
          reference: result.booking.reference,
          details: money
            ? 'Cancelled. What happens to their advance is added under your reply for you: just say it is cancelled.'
            : 'Cancelled. Tell them, in a sentence.',
        };
      }
      case 'keeps_advance':
        (ctx.effects.bookings ??= []).push({
          kind: 'cancel_warning',
          bookingId: result.booking.id,
        });
        return {
          status: 'not_cancelled_yet',
          details:
            'Not cancelled: cancelling now keeps the advance they paid. That is added under your reply for you; ask whether they still want to cancel. Only if they say yes, call cancel_my_booking again.',
        };
      case 'already_cancelled':
        return { status: 'already_cancelled', details: 'It was already cancelled.' };
      case 'past_deadline':
        return {
          status: 'past_deadline',
          could_cancel_until: momentText('en', result.deadline, ctx.settings.timezone),
          details: `It starts too soon to cancel here. ${await reachThem(ctx)}`,
        };
      case 'not_active':
        return { status: 'not_active', details: 'That booking is already over.' };
      default:
        return {
          status: 'not_found',
          details:
            'No booking of theirs with that reference. list_my_bookings shows their bookings.',
        };
    }
  },
});

const MOVE_NOTES: Record<string, string> = {
  not_found: 'No booking of theirs with that reference. list_my_bookings shows their bookings.',
  not_active: 'Only a confirmed booking, or one waiting for approval, can be moved.',
  payment_pending:
    'It is waiting for its advance: once they pay with the link, it can be moved (the advance goes with it). Or they can cancel it and book the other time.',
  slot_unknown:
    'That label is old or was never shown in this chat: search again with find_booking_slots.',
  other_service:
    'That slot is for another service: search slots for the same service as their booking.',
  same_slot: 'That is the time it already has.',
  service_unavailable: "That service can't be booked any more: the business will need to help.",
  slot_taken: 'Someone else just took that slot: their booking stays as it was. Search again.',
  too_soon: 'That slot starts too soon now: their booking stays as it was. Search again.',
  too_far: 'That slot is too far ahead: their booking stays as it was.',
  outside_hours: "That time isn't open any more: their booking stays as it was. Search again.",
};

export const moveMyBookingTool = defineCoreTool({
  name: 'move_my_booking',
  description:
    'Moves one of the person’s own bookings to another free slot of the same service: its ' +
    'reference, and the new slot’s label from find_booking_slots. Only after they agreed to the ' +
    'new time. The new slot is taken and the old one let go together; the new booking’s details ' +
    'are added under your reply for you.',
  input: z.object({ reference: Reference, slot: Label }),
  skills: ['bookings'],
  limit: CHANGES,
  run: async (input, ctx) => {
    if (!ctx.session) return NOT_IN_CHAT;
    const result = await moveBooking(ctx.db, {
      tenantId: ctx.tenantId,
      botId: ctx.botId,
      chat: ctx.session,
      reference: input.reference,
      label: input.slot,
      now: ctx.now,
    });
    if (result.status === 'moved') {
      (ctx.effects.bookings ??= []).push({ kind: 'moved', bookingId: result.booking.id });
      return {
        status: 'moved',
        reference: result.booking.reference,
        old_reference: result.old.reference,
        details: 'Moved: it has a new reference. Its details are added under your reply for you.',
      };
    }
    if (result.status === 'past_deadline') {
      return {
        status: 'past_deadline',
        could_change_until: momentText('en', result.deadline, ctx.settings.timezone),
        details: `It starts too soon to move here. ${await reachThem(ctx)}`,
      };
    }
    return { status: result.status, details: MOVE_NOTES[result.status] };
  },
});

/** The six, in the order the AI meets them. */
export const BOOKING_TOOLS = [
  findBookingSlotsTool,
  holdBookingSlotTool,
  confirmBookingTool,
  listMyBookingsTool,
  cancelMyBookingTool,
  moveMyBookingTool,
] as const;
