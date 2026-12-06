import { useQuery } from '@tanstack/react-query';
import {
  BadgeIndianRupee,
  Ban,
  CircleCheck,
  CircleCheckBig,
  CircleX,
  Clock,
  CreditCard,
  HandCoins,
  Hourglass,
  RotateCcw,
  TimerOff,
  TriangleExclamationPoint,
  Undo2,
  UserX,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { ApiError, get } from './api';
import {
  addDays,
  minutesInWords,
  minutesIntoDay,
  minutesOf,
  momentLabel,
  paiseOf,
  rupees,
  rupeesInput,
  timeRangeLabel,
  weekdayOf,
} from './format';
import type {
  Booking,
  BookingErrorCode,
  BookingPayments,
  BookingReminder,
  BookingService,
  BookingSettings,
  BookingSetup,
  BookingSlot,
  BookingStatus,
  BookingTemplates,
  HoursInterval,
  OpeningHours,
  PaymentStatus,
  ServiceAdvance,
  Weekday,
} from './types';

/**
 * Bookings in the dashboard (docs/BOOKINGS.md): what the setup tab (pages/bot-bookings.tsx) and
 * the day page (pages/bookings.tsx) share. The queries, how each status looks, the API's
 * refusals in plain words, opening hours read the way packages/core reads them, and where each
 * booking sits on the day grid. Everything that does sums is pure, and unit-tested.
 */

/* ───────────── Queries (live hint `booking.updated` refreshes all of them, live.ts) ───────────── */

export function useBookingSetup(botId: string | undefined) {
  return useQuery({
    queryKey: ['booking-setup', botId],
    queryFn: () => get<BookingSetup>(`/api/bots/${botId}/booking-setup`),
    enabled: Boolean(botId),
  });
}

/**
 * A day's bookings and blocks. `from` and `to` are dates a day either side of the one shown, so
 * the day is covered however the API reads them (dates on the bot's clock, or UTC); the page
 * keeps only what overlaps the day (`onDay`, once the bot's time zone is known).
 */
export function useDayBookings(botId: string | undefined, day: string, timeZone?: string) {
  return useQuery({
    queryKey: ['bookings', botId, day],
    queryFn: () =>
      get<{ bookings: Booking[] }>(
        `/api/bots/${botId}/bookings?from=${addDays(day, -1)}&to=${addDays(day, 1)}`,
      ),
    enabled: Boolean(botId),
    // Payments and refunds are settled by the worker, which sends no live hint. So while money
    // is on its way for a booking on this day, the day is asked for again every little while.
    refetchInterval: (query) => {
      const shown = (query.state.data?.bookings ?? []).filter(
        (b) => !timeZone || onDay(b, day, timeZone),
      );
      return waitingOnPayments(shown) ? PAYMENT_CHECK_MS : false;
    },
  });
}

/** The account's own Razorpay for advances (§11): one per account, shared by every bot. */
export function useBookingPayments() {
  return useQuery({
    queryKey: ['booking-payments'],
    queryFn: () => get<BookingPayments>('/api/booking-payments'),
  });
}

/** Free starts for a service on a date, for "Add booking". */
export function useBookingSlots(botId: string, serviceId: string, date: string) {
  return useQuery({
    queryKey: ['booking-slots', botId, serviceId, date],
    queryFn: () =>
      get<{ slots: BookingSlot[] }>(
        `/api/bots/${botId}/booking-slots?serviceId=${encodeURIComponent(serviceId)}&date=${date}`,
      ),
    enabled: Boolean(serviceId && date),
  });
}

/* ───────────── The rules (§2) ───────────── */

export const DEFAULT_SETTINGS: BookingSettings = {
  enabled: false,
  windowDays: 14,
  minNoticeMinutes: 60,
  holdMinutes: 10,
  cancelDeadlineMinutes: 120,
  refundDeadlineMinutes: 1440,
  maxActivePerCustomer: 2,
  approvalRequired: false,
  remindDayBefore: true,
  remindHoursBefore: 2,
  timezone: 'Asia/Kolkata',
};

export type NumberRule =
  | 'windowDays'
  | 'minNoticeMinutes'
  | 'holdMinutes'
  | 'cancelDeadlineMinutes'
  | 'refundDeadlineMinutes'
  | 'maxActivePerCustomer';

/**
 * Each number's allowed range, as the API checks it. In the order the rules card shows them: the
 * two deadlines last, side by side.
 */
export const LIMITS: Record<NumberRule, { min: number; max: number }> = {
  windowDays: { min: 1, max: 90 },
  minNoticeMinutes: { min: 0, max: 2880 },
  holdMinutes: { min: 2, max: 30 },
  maxActivePerCustomer: { min: 1, max: 10 },
  cancelDeadlineMinutes: { min: 0, max: 10080 },
  refundDeadlineMinutes: { min: 0, max: 10080 },
};

/* ───────────── How each status looks: a word and an icon, never colour alone ───────────── */

export interface Look {
  label: string;
  icon: LucideIcon;
  /** The card's class (bk-card is-…). */
  tone: string;
  /** The badge's tone in the side panel. */
  badge: string;
}

export const LOOKS: Record<BookingStatus, Look> = {
  held: { label: 'Held', icon: Hourglass, tone: 'held', badge: 'warn' },
  pending_approval: {
    label: 'Waiting for approval',
    icon: Clock,
    tone: 'pending',
    badge: 'warn',
  },
  pending_payment: {
    label: 'Waiting for payment',
    icon: CreditCard,
    tone: 'payment',
    badge: 'warn',
  },
  confirmed: { label: 'Confirmed', icon: CircleCheck, tone: 'confirmed', badge: 'accent' },
  completed: { label: 'Completed', icon: CircleCheckBig, tone: 'completed', badge: 'ok' },
  no_show: { label: 'No-show', icon: UserX, tone: 'no-show', badge: 'bad' },
  cancelled: { label: 'Cancelled', icon: CircleX, tone: 'cancelled', badge: '' },
  expired: { label: 'Expired', icon: TimerOff, tone: 'expired', badge: '' },
};

const BLOCK: Look = { label: 'Blocked', icon: Ban, tone: 'block', badge: '' };
const REMOVED_BLOCK: Look = { label: 'Block removed', icon: Ban, tone: 'cancelled', badge: '' };

export const lookOf = (booking: Booking): Look =>
  booking.kind === 'block'
    ? booking.status === 'cancelled' || booking.status === 'expired'
      ? REMOVED_BLOCK
      : BLOCK
    : LOOKS[booking.status];

/** Gone from the slot: hidden on the day unless "Show cancelled" is on. */
export const isGone = (booking: Booking) =>
  booking.status === 'cancelled' || booking.status === 'expired';

/** Soonest first; the same time by resource name. */
export const soonestFirst = (list: Booking[]) =>
  [...list].sort(
    (a, b) =>
      Date.parse(a.startsAt) - Date.parse(b.startsAt) ||
      a.resourceName.localeCompare(b.resourceName),
  );

/** Who or what it is for, in one line: the customer, or the block's reason. */
export const titleOf = (booking: Booking) =>
  booking.kind === 'block'
    ? booking.blockReason?.trim() || 'Blocked'
    : booking.customerName?.trim() || 'No name given';

/** The legend on the day page, in the order a booking lives. */
export const LEGEND: Look[] = [
  LOOKS.held,
  LOOKS.pending_approval,
  LOOKS.pending_payment,
  LOOKS.confirmed,
  BLOCK,
  LOOKS.completed,
  LOOKS.no_show,
];

/* ───────────── Advances (milestone 2, §11–§14) ───────────── */

/** A booking's advance in words and an icon, never colour alone; its tone is a badge's. */
export interface PaymentLook {
  label: string;
  icon: LucideIcon;
  tone: '' | 'ok' | 'warn' | 'bad';
}

export const PAYMENT_LOOKS: Record<Exclude<PaymentStatus, 'none'>, PaymentLook> = {
  awaiting: { label: 'Awaiting payment', icon: HandCoins, tone: 'warn' },
  paid: { label: 'Paid', icon: BadgeIndianRupee, tone: 'ok' },
  refund_pending: { label: 'Refunding', icon: RotateCcw, tone: 'warn' },
  refunded: { label: 'Refunded', icon: Undo2, tone: '' },
  refund_failed: { label: 'Refund failed', icon: TriangleExclamationPoint, tone: 'bad' },
  kept: { label: 'Advance kept', icon: Wallet, tone: '' },
};

/** How a booking's advance stands; null when there is none to speak of (and on blocks). */
export function paymentLookOf(booking: Booking): PaymentLook | null {
  if (booking.kind === 'block') return null;
  // `none` has no look; a status this dashboard doesn't know yet shows nothing, not a broken page.
  const looks: Partial<Record<string, PaymentLook>> = PAYMENT_LOOKS;
  return looks[booking.paymentStatus] ?? null;
}

/**
 * The advance beside a booking's status on the day (its card, its row, its name): left out
 * where the status already says it, so a small card isn't "Waiting for payment · Awaiting
 * payment". The side panel always shows it, with the time the slot is held until.
 */
export function dayPaymentLookOf(booking: Booking): PaymentLook | null {
  if (booking.status === 'pending_payment' && booking.paymentStatus === 'awaiting') return null;
  return paymentLookOf(booking);
}

/**
 * "Refund advance" is offered (to owners and admins) for an advance that came in and hasn't gone
 * back: paid, kept after a late cancellation or a no-show, or a refund that failed (§14).
 */
export const canRefund = (booking: Booking) =>
  booking.kind === 'booking' &&
  booking.advancePaise > 0 &&
  (booking.paymentStatus === 'paid' ||
    booking.paymentStatus === 'kept' ||
    booking.paymentStatus === 'refund_failed');

/** Money on its way that only the worker sees arrive: a payment link out, an unconfirmed refund. */
export const waitingOnPayments = (bookings: Booking[]) =>
  bookings.some((b) => b.paymentStatus === 'awaiting' || b.paymentStatus === 'refund_pending');

/** How often a day with money on its way is asked for again (the worker checks every minute). */
export const PAYMENT_CHECK_MS = 20_000;

/**
 * Why advances can't be taken now: no account connected, or Razorpay refusing its keys. null
 * when they can, or while it isn't known yet (nothing to warn about before the answer).
 */
export function paymentsProblem(
  payments: BookingPayments | undefined,
): 'not_connected' | 'failing' | null {
  if (!payments) return null;
  if (!payments.connected) return 'not_connected';
  return payments.status === 'failing' ? 'failing' : null;
}

/** The service form's choices, in the order the select shows them. */
export const ADVANCE_KINDS: { value: ServiceAdvance['kind']; label: string }[] = [
  { value: 'none', label: 'No advance' },
  { value: 'full', label: 'Full price' },
  { value: 'fixed', label: 'Fixed amount' },
  { value: 'percent', label: 'Percentage' },
];

/** The advance boxes in the service form, as typed. */
export interface AdvanceForm {
  kind: ServiceAdvance['kind'];
  /** fixed: rupees, like the price box ("500", "99.50"). */
  amount: string;
  /** percent: a whole number. */
  percent: string;
}

/** A saved advance in the boxes (or none, for a new service). */
export function advanceFormOf(advance: ServiceAdvance | undefined): AdvanceForm {
  return {
    kind: advance?.kind ?? 'none',
    amount: advance?.kind === 'fixed' && advance.value !== null ? rupeesInput(advance.value) : '',
    percent: advance?.kind === 'percent' && advance.value !== null ? String(advance.value) : '',
  };
}

/**
 * The advance to save, or what's wrong with the boxes, checked as the API checks it: a fixed sum
 * from ₹1 up to the price, a percentage from 1 to 100. A free service asks for none, whatever was
 * chosen. While the price isn't a price yet (`null`), a fixed sum isn't held against it.
 */
export function advanceFrom(
  form: AdvanceForm,
  pricePaise: number | null,
): { advance: ServiceAdvance; problem: null } | { advance: null; problem: string } {
  if (pricePaise === 0 || form.kind === 'none') {
    return { advance: { kind: 'none', value: null }, problem: null };
  }
  if (form.kind === 'full') return { advance: { kind: 'full', value: null }, problem: null };
  if (form.kind === 'fixed') {
    const paise = paiseOf(form.amount);
    if (paise === null) {
      return { advance: null, problem: 'Advance amount: rupees, like 500 or 99.50.' };
    }
    if (paise < 100) return { advance: null, problem: 'Advance amount: at least ₹1.' };
    if (pricePaise !== null && paise > pricePaise) {
      return {
        advance: null,
        problem: `Advance amount: no more than the price (${rupees(pricePaise)}).`,
      };
    }
    return { advance: { kind: 'fixed', value: paise }, problem: null };
  }
  const typed = form.percent.trim();
  const percent = /^\d{1,3}$/.test(typed) ? Number(typed) : 0;
  if (percent < 1 || percent > 100) {
    return { advance: null, problem: 'Advance (%): a whole number from 1 to 100.' };
  }
  return { advance: { kind: 'percent', value: percent }, problem: null };
}

/**
 * The advance as the services list says it, from the API's own sum (`advancePaise`), never worked
 * out here: "Advance ₹500", "Advance ₹360 (30%)", "Advance ₹1,200 (full price)". null for none.
 */
export function advanceLabel(
  service: Pick<BookingService, 'advance' | 'advancePaise'>,
): string | null {
  const { advance, advancePaise } = service;
  if (advance.kind === 'none' || advancePaise <= 0) return null;
  const amount = `Advance ${rupees(advancePaise)}`;
  if (advance.kind === 'percent' && advance.value !== null) return `${amount} (${advance.value}%)`;
  if (advance.kind === 'full') return `${amount} (full price)`;
  return amount;
}

/* ───────────── The API's refusals, in plain words ───────────── */

export const problemCode = (err: unknown): BookingErrorCode | null =>
  err instanceof ApiError ? (err.code as BookingErrorCode) : null;

/** The bookings a `409 has_bookings` came with (a block over them, a resource archived). */
export function bookingsIn(err: unknown): Booking[] {
  if (!(err instanceof ApiError) || err.code !== 'has_bookings') return [];
  const list = err.details.bookings;
  return Array.isArray(list) ? (list as Booking[]) : [];
}

/** What went wrong, for the person who tried: ours for the codes we know, else the API's. */
export function problemText(
  err: unknown,
  words: { resource?: string; settings?: BookingSettings } = {},
): string {
  if (!(err instanceof ApiError)) {
    return err instanceof Error ? err.message : 'Something went wrong. Please try again.';
  }
  const settings = words.settings;
  switch (err.code as BookingErrorCode) {
    case 'slot_taken':
      return `${words.resource ?? 'That'} is already booked at that time. Pick another time${words.resource ? ' or another resource' : ''}.`;
    case 'outside_hours':
      return `That time is outside ${words.resource ? `${words.resource}'s` : 'the'} opening hours.`;
    case 'too_soon':
      if (!settings) return err.message;
      return settings.minNoticeMinutes === 0
        ? 'That time has already passed.'
        : `That's too soon: nothing can start within ${minutesInWords(settings.minNoticeMinutes)} of now.`;
    case 'too_far':
      return settings
        ? `That's further ahead than bookings go (${settings.windowDays} ${settings.windowDays === 1 ? 'day' : 'days'}).`
        : err.message;
    case 'too_many_bookings':
      return 'This customer already has as many upcoming bookings as allowed.';
    case 'past_deadline':
      return "It's too close to the start to change this booking now.";
    case 'not_found':
      return 'It was changed or removed a moment ago. The page shows it as it is now.';
    case 'nothing_to_refund':
      return 'There’s nothing left to refund: this booking’s advance has already gone back.';
    case 'payments_unavailable':
      return 'No Razorpay account is connected, so advances can’t be taken or refunded. An owner or admin can connect one under Payments, on a bot’s Bookings tab.';
    case 'razorpay_failed':
      return 'Razorpay didn’t answer as expected just now, so nothing was changed. Try again in a minute.';
    case 'live_keys':
      return 'That is a live key. Replyo takes test-mode keys only (rzp_test_…).';
    case 'keys_rejected':
      return "Razorpay didn't accept that key id and secret. Copy them again from Razorpay's dashboard (Settings → API keys).";
    case 'razorpay_unreachable':
      return 'Couldn’t reach Razorpay to check the keys, so nothing was saved. Try again in a minute.';
    default:
      // Including payments_pending: the API says which payments or refunds are still open.
      return err.message;
  }
}

/* ───────────── Opening hours, read the way packages/core reads them ───────────── */

export const WEEKDAYS: { key: Weekday; short: string; long: string }[] = [
  { key: 'mon', short: 'Mon', long: 'Monday' },
  { key: 'tue', short: 'Tue', long: 'Tuesday' },
  { key: 'wed', short: 'Wed', long: 'Wednesday' },
  { key: 'thu', short: 'Thu', long: 'Thursday' },
  { key: 'fri', short: 'Fri', long: 'Friday' },
  { key: 'sat', short: 'Sat', long: 'Saturday' },
  { key: 'sun', short: 'Sun', long: 'Sunday' },
];

const DAY = 1440;
/** From and to, in minutes past a day's midnight. */
export type Span = [number, number];

/** ["18:00", "02:00"] → [1080, 1560]: an end at or before the start runs past midnight. */
export function spanOf([start, end]: HoursInterval): Span | null {
  const from = minutesOf(start);
  const to = minutesOf(end);
  if (from === null || to === null || from === DAY) return null;
  return [from, to <= from ? to + DAY : to];
}

const spansOf = (intervals: HoursInterval[] | undefined) =>
  (intervals ?? []).map(spanOf).filter((span): span is Span => span !== null);

/** One date's planned spans: a special day wins, then a holiday (closed), then the week. */
export function plannedSpans(hours: OpeningHours, date: string): Span[] {
  const special = hours.special?.find((s) => s.date === date);
  if (special) return spansOf(special.hours);
  if (hours.holidays?.some((h) => h.date === date)) return [];
  return spansOf(hours.weekly[weekdayOf(date)]);
}

function merge(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const out: Span[] = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** When it's open within one day (0–1440): that day's spans and the night before's spill. */
export function openSpans(hours: OpeningHours, date: string): Span[] {
  const today = plannedSpans(hours, date).map(([from, to]): Span => [from, Math.min(to, DAY)]);
  const spill = plannedSpans(hours, addDays(date, -1))
    .filter(([, to]) => to > DAY)
    .map(([, to]): Span => [0, to - DAY]);
  return merge([...spill, ...today]);
}

/** The gaps between open spans within [from, to]: closed time to shade. */
export function closedSpans(open: Span[], from: number, to: number): Span[] {
  const out: Span[] = [];
  let at = from;
  for (const [a, b] of merge(open)) {
    if (b <= at) continue;
    if (a >= to) break;
    if (a > at) out.push([at, a]);
    at = Math.max(at, b);
  }
  if (at < to) out.push([at, to]);
  return out;
}

const describe = (intervals: HoursInterval[] | undefined) => {
  const spans = spansOf(intervals);
  if (spans.length === 0) return 'closed';
  return spans
    .sort((a, b) => a[0] - b[0])
    .map(([from, to]) => (from === 0 && to === DAY ? 'all day' : timeRangeLabel(from, to)))
    .join(', ');
};

/** "Mon–Fri 9 am–9 pm · Sat 10 am–2 pm · Sun closed", or "Every day 6 am–11 pm". */
export function weeklySummary(hours: OpeningHours): string {
  const groups: { from: number; to: number; text: string }[] = [];
  WEEKDAYS.forEach((day, index) => {
    const text = describe(hours.weekly[day.key]);
    const last = groups[groups.length - 1];
    if (last && last.text === text && last.to === index - 1) last.to = index;
    else groups.push({ from: index, to: index, text });
  });
  const extras = (hours.holidays?.length ?? 0) + (hours.special?.length ?? 0);
  const more = extras > 0 ? ` · ${extras} special ${extras === 1 ? 'day' : 'days'}` : '';
  if (groups.length === 1) {
    const only = groups[0]!.text;
    return `${only === 'closed' ? 'Closed every day' : `Every day ${only}`}${more}`;
  }
  const name = (index: number) => WEEKDAYS[index]!.short;
  return (
    groups
      .map(({ from, to, text }) =>
        from === to
          ? `${name(from)} ${text}`
          : `${name(from)}${to - from === 1 ? ', ' : '–'}${name(to)} ${text}`,
      )
      .join(' · ') + more
  );
}

/* ───────────── The day grid: where each booking sits ───────────── */

/** A booking on the shown day, in minutes from its midnight, and its lane among overlaps. */
export interface Placed {
  booking: Booking;
  start: number;
  end: number;
  /** It began the day before, or goes on into the next. */
  cutStart: boolean;
  cutEnd: boolean;
  lane: number;
  lanes: number;
}

/** The shortest a card is drawn (minutes), so a short booking stays readable and clickable. */
export const MIN_CARD_MINUTES = 20;

/** Does the booking overlap the shown day on the bot's clock? */
export function onDay(booking: Booking, day: string, timeZone: string): boolean {
  return (
    minutesIntoDay(booking.endsAt, day, timeZone) > 0 &&
    minutesIntoDay(booking.startsAt, day, timeZone) < DAY
  );
}

/**
 * One resource's bookings laid out on the day: cut to the day, side by side where they
 * overlap (only cancelled or expired ones can: the database keeps busy ones apart).
 */
export function placeBookings(bookings: Booking[], day: string, timeZone: string): Placed[] {
  const items = bookings
    .map((booking) => {
      const start = minutesIntoDay(booking.startsAt, day, timeZone);
      const end = minutesIntoDay(booking.endsAt, day, timeZone);
      return {
        booking,
        start: Math.max(0, start),
        end: Math.min(DAY, end),
        cutStart: start < 0,
        cutEnd: end > DAY,
        lane: 0,
        lanes: 1,
      };
    })
    .filter((item) => item.end > item.start)
    .sort((a, b) => a.start - b.start || b.end - a.end || a.booking.id.localeCompare(b.booking.id));
  let cluster: Placed[] = [];
  let laneEnds: number[] = [];
  let clusterEnd = -1;
  const close = () => {
    for (const item of cluster) item.lanes = laneEnds.length;
    cluster = [];
    laneEnds = [];
  };
  for (const item of items) {
    // Drawn at least MIN_CARD_MINUTES tall, so lanes are decided by what's drawn.
    const drawnEnd = Math.max(item.end, item.start + MIN_CARD_MINUTES);
    if (item.start >= clusterEnd) close();
    let lane = laneEnds.findIndex((end) => end <= item.start);
    if (lane < 0) lane = laneEnds.push(0) - 1;
    laneEnds[lane] = drawnEnd;
    item.lane = lane;
    clusterEnd = Math.max(clusterEnd, drawnEnd);
    cluster.push(item);
  }
  close();
  return items;
}

/** Hours shown when nothing says when it's open: 6 am to 11 pm. */
export const FALLBACK_HOURS: Span = [6 * 60, 23 * 60];

/**
 * The grid's rows, in whole hours: across the open hours it knows of and every booking shown,
 * at least four hours long.
 */
export function gridRange(spans: Span[], placed: { start: number; end: number }[]): Span {
  const all = [...spans, ...placed.map((p): Span => [p.start, p.end])];
  if (all.length === 0) return FALLBACK_HOURS;
  let from = Math.floor(Math.min(...all.map((s) => s[0])) / 60) * 60;
  let to = Math.ceil(Math.max(...all.map((s) => s[1])) / 60) * 60;
  from = Math.max(0, from);
  to = Math.min(DAY, to);
  if (to - from < 240) {
    to = Math.min(DAY, from + 240);
    from = Math.max(0, to - 240);
  }
  return [from, to];
}

/* ───────────── Reminders and WhatsApp templates (§15) ───────────── */

/** The account's WhatsApp templates for bookings (refreshed by the live hint `booking.updated`). */
export function useBookingTemplates() {
  return useQuery({
    queryKey: ['booking-templates'],
    queryFn: () => get<BookingTemplates>('/api/booking-templates'),
  });
}

/** The hours-before reminder's range, as the API checks it (0: none). */
export const REMINDER_HOURS = { min: 0, max: 12 } as const;

const HOUR_MS = 3_600_000;

/** "A day before", "2 hours before". */
export const reminderName = (kind: BookingReminder['kind'], hours: number) =>
  kind === 'day' ? 'A day before' : `${hours} ${hours === 1 ? 'hour' : 'hours'} before`;

/** One reminder of a booking, as the side panel says it. */
export interface ReminderLine {
  kind: BookingReminder['kind'] | 'none';
  /** sent: in their chat; failed: sent, not delivered; skipped: dealt with, not sent; planned: to come; none: won't come. */
  state: 'sent' | 'failed' | 'skipped' | 'planned' | 'none';
  /** "A day before" */
  name: string;
  /** What happened, or will, in a few words. */
  text: string;
}

/** Why a reminder's message didn't arrive, from the send queue's code. */
function undelivered(error: string | null): string {
  switch (error) {
    case 'template_error':
      return 'WhatsApp refused the template. Check its name and language in the bot’s Bookings tab.';
    case 'window_closed':
      return 'WhatsApp’s 24 hours had run out, and no template went with it.';
    case 'blocked':
      return 'They blocked the bot.';
    case 'opted_out':
      return 'They turned automated messages off.';
    case 'channel_paused':
    case 'channel_disconnected':
      return 'The app wasn’t connected.';
    default:
      return 'The app didn’t take it.';
  }
}

/**
 * Each reminder of a booking, for the side panel (docs/BOOKINGS.md §15, the same rules as
 * packages/core's reminders.ts): the ones dealt with — reminded (and whether it arrived), or not
 * and why — then, for a confirmed booking still ahead, the ones to come, or why one won't.
 */
export function reminderLines(
  booking: Booking,
  settings: Pick<BookingSettings, 'remindDayBefore' | 'remindHoursBefore' | 'timezone'>,
  now: number,
): ReminderLine[] {
  if (booking.kind !== 'booking') return [];
  const hours = settings.remindHoursBefore;
  const lines: ReminderLine[] = [];
  for (const done of booking.reminders ?? []) {
    const name = reminderName(done.kind, hours);
    const when = momentLabel(done.at, settings.timezone);
    if (done.outcome === 'sent') {
      const failed = done.delivery?.status === 'failed' || done.delivery?.status === 'cancelled';
      lines.push(
        failed
          ? {
              kind: done.kind,
              state: 'failed',
              name,
              text: `Not delivered. ${undelivered(done.delivery?.error ?? null)}`,
            }
          : {
              kind: done.kind,
              state: 'sent',
              name,
              text: `Reminded ${when}${done.delivery?.template ? ', with the WhatsApp template' : ''}${done.delivery?.status === 'read' ? '. Read.' : done.delivery?.status === 'delivered' ? '. Delivered.' : '.'}`,
            },
      );
    } else {
      lines.push({
        kind: done.kind,
        state: 'skipped',
        name,
        text:
          done.outcome === 'no_template'
            ? 'Not reminded: on WhatsApp, more than 24 hours after they last wrote only an approved template can go, and none is set.'
            : 'Not reminded: their chat couldn’t take a message then (they blocked the bot or turned messages off, or the app wasn’t connected).',
      });
    }
  }
  const start = Date.parse(booking.startsAt);
  if (booking.status !== 'confirmed' || now >= start) return lines;
  const dealt = new Set((booking.reminders ?? []).map((r) => r.kind));
  const wanted = (['day', 'hours'] as const).filter(
    (kind) => !dealt.has(kind) && (kind === 'day' ? settings.remindDayBefore : hours > 0),
  );
  if (wanted.length === 0) return lines;
  if (booking.conversationId === null) {
    return [
      ...lines,
      {
        kind: 'none',
        state: 'none',
        name: 'No reminders',
        text: 'There’s no chat to send them in: let them know yourself if you need to.',
      },
    ];
  }
  const made = Date.parse(booking.createdAt);
  const hoursAt = hours > 0 ? start - hours * HOUR_MS : null;
  for (const kind of wanted) {
    const at = kind === 'day' ? start - 24 * HOUR_MS : hoursAt!;
    const name = reminderName(kind, hours);
    if (made > at - HOUR_MS) {
      lines.push({
        kind,
        state: 'none',
        name,
        text: 'None: it was booked less than an hour before then, so the confirmation does.',
      });
    } else if (kind === 'day' && hoursAt !== null && now >= hoursAt) {
      lines.push({ kind, state: 'none', name, text: 'None: the closer one goes instead.' });
    } else {
      lines.push({
        kind,
        state: 'planned',
        name,
        text:
          now >= at
            ? 'Going out in the next few minutes.'
            : `${momentLabel(new Date(at).toISOString(), settings.timezone)}.`,
      });
    }
  }
  return lines;
}
