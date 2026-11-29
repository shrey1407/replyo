import { useQuery } from '@tanstack/react-query';
import {
  Ban,
  CircleCheck,
  CircleCheckBig,
  CircleX,
  Clock,
  Hourglass,
  TimerOff,
  UserX,
  type LucideIcon,
} from 'lucide-react';
import { ApiError, get } from './api';
import {
  addDays,
  minutesInWords,
  minutesIntoDay,
  minutesOf,
  timeRangeLabel,
  weekdayOf,
} from './format';
import type {
  Booking,
  BookingErrorCode,
  BookingSettings,
  BookingSetup,
  BookingSlot,
  BookingStatus,
  HoursInterval,
  OpeningHours,
  Weekday,
} from './types';

/**
 * Bookings in the dashboard (docs/BOOKINGS.md): what the setup tab (pages/bot-bookings.tsx) and
 * the day page (pages/bookings.tsx) share. The queries, how each status looks, the API's
 * refusals in plain words, opening hours read the way packages/core reads them, and where each
 * booking sits on the day grid. Everything that does sums is pure, and unit-tested.
 */

/* ───────────── Queries (live hint `booking.updated` refreshes all three, live.ts) ───────────── */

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
 * keeps only what overlaps the day (`onDay`).
 */
export function useDayBookings(botId: string | undefined, day: string) {
  return useQuery({
    queryKey: ['bookings', botId, day],
    queryFn: () =>
      get<{ bookings: Booking[] }>(
        `/api/bots/${botId}/bookings?from=${addDays(day, -1)}&to=${addDays(day, 1)}`,
      ),
    enabled: Boolean(botId),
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
  maxActivePerCustomer: 2,
  approvalRequired: false,
  timezone: 'Asia/Kolkata',
};

export type NumberRule =
  | 'windowDays'
  | 'minNoticeMinutes'
  | 'holdMinutes'
  | 'cancelDeadlineMinutes'
  | 'maxActivePerCustomer';

/** Each number's allowed range, as the API checks it. */
export const LIMITS: Record<NumberRule, { min: number; max: number }> = {
  windowDays: { min: 1, max: 90 },
  minNoticeMinutes: { min: 0, max: 2880 },
  holdMinutes: { min: 2, max: 30 },
  cancelDeadlineMinutes: { min: 0, max: 10080 },
  maxActivePerCustomer: { min: 1, max: 10 },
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
  LOOKS.confirmed,
  BLOCK,
  LOOKS.completed,
  LOOKS.no_show,
];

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
    default:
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
