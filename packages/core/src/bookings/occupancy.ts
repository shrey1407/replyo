import { addDays, type OpeningHours } from '../skills/hours.js';
import { openSpans } from './availability.js';
import { daysBetween, localTime, MINUTES_PER_DAY } from './time.js';

/**
 * How full a resource was in a period (docs/BOOKINGS.md §16): booked minutes over open minutes,
 * and the same by hour of the day. A pure function, like availability.ts, and on the same clock:
 * the resource's open spans come from the opening-hours code (availability's openSpans, so
 * holidays, special days and overnight hours count the same as for slots), in minutes on the
 * business's clock.
 *
 * - Open: the opening hours inside the period, less the owner's blocks (it couldn't be booked).
 * - Booked: bookings that took the resource — confirmed, completed, no-show (the slot was held
 *   for them, whoever came) — inside the open time, so a booking the team made outside the hours
 *   never makes a resource fuller than full. The buffer after a booking isn't booked time.
 * - By hour: the same minutes by the hour of the day they fall in (6–7 pm is 18), and how many
 *   bookings started in each hour.
 *
 * On a day the clock changes (summer time; never in India) an hour can land in its neighbour.
 */

export interface TimeRange {
  startsAt: Date;
  endsAt: Date;
}

export interface OccupancyInput {
  /** The bot's time zone: opening hours and hours of the day are on its clock. */
  timeZone: string;
  /** The resource's own hours, else the bot's. None: never open. */
  hours: OpeningHours | undefined;
  /** The period, [from, to). */
  from: Date;
  to: Date;
  /** Bookings that took the resource (confirmed, completed, no-show). */
  booked: readonly TimeRange[];
  /** The owner's blocks in force. */
  blocked: readonly TimeRange[];
}

export interface HourOccupancy {
  /** 0–23 on the business's clock. */
  hour: number;
  openMinutes: number;
  bookedMinutes: number;
  /** Bookings that started in this hour, in the period. */
  bookings: number;
}

export interface Occupancy {
  openMinutes: number;
  bookedMinutes: number;
  /** Opening hours the blocks took away. */
  blockedMinutes: number;
  /** Every hour of the day, 0 to 23. */
  byHour: HourOccupancy[];
}

type Span = [number, number];

/** Overlapping or touching spans made one, sorted. */
function merge(spans: Span[]): Span[] {
  const sorted = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Span[] = [];
  for (const [a, b] of sorted) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** What two sets of merged spans share. */
function intersect(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const from = Math.max(a[i]![0], b[j]![0]);
    const to = Math.min(a[i]![1], b[j]![1]);
    if (to > from) out.push([from, to]);
    if (a[i]![1] < b[j]![1]) i += 1;
    else j += 1;
  }
  return out;
}

/** `a` without what `b` covers (both merged). */
function subtract(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  for (const [from, to] of a) {
    let at = from;
    for (const [c, d] of b) {
      if (d <= at) continue;
      if (c >= to) break;
      if (c > at) out.push([at, c]);
      at = Math.max(at, d);
    }
    if (at < to) out.push([at, to]);
  }
  return out;
}

const total = (spans: Span[]) => spans.reduce((sum, [a, b]) => sum + (b - a), 0);

/** Adds each span's minutes to the hours of the day they fall in. */
function byHourOf(spans: Span[], into: number[]): void {
  for (const [from, to] of spans) {
    for (let at = from; at < to;) {
      const next = Math.min(to, (Math.floor(at / 60) + 1) * 60);
      into[Math.floor(at / 60) % 24]! += next - at;
      at = next;
    }
  }
}

export function occupancy(input: OccupancyInput): Occupancy {
  const { timeZone } = input;
  const empty = (): Occupancy => ({
    openMinutes: 0,
    bookedMinutes: 0,
    blockedMinutes: 0,
    byHour: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      openMinutes: 0,
      bookedMinutes: 0,
      bookings: 0,
    })),
  });
  if (input.to <= input.from) return empty();
  // Minutes after midnight of the day before the period, on the business's clock: that day's
  // overnight hours run into the first one.
  const base = addDays(localTime(input.from, timeZone).date, -1);
  const minutesOf = (instant: Date) => {
    const at = localTime(instant, timeZone);
    return daysBetween(base, at.date) * MINUTES_PER_DAY + at.minutes;
  };
  const period: Span = [minutesOf(input.from), minutesOf(input.to)];
  const spansOf = (ranges: readonly TimeRange[]) =>
    merge(ranges.map((r): Span => [minutesOf(r.startsAt), minutesOf(r.endsAt)]));

  const hours = input.hours
    ? intersect(
        openSpans(input.hours, base, base, addDays(localTime(input.to, timeZone).date, 1)),
        [period],
      )
    : [];
  const open = subtract(hours, spansOf(input.blocked));
  const booked = intersect(open, spansOf(input.booked));

  const result = empty();
  result.openMinutes = total(open);
  result.bookedMinutes = total(booked);
  result.blockedMinutes = total(hours) - result.openMinutes;
  const openByHour = new Array<number>(24).fill(0);
  const bookedByHour = new Array<number>(24).fill(0);
  byHourOf(open, openByHour);
  byHourOf(booked, bookedByHour);
  for (const entry of result.byHour) {
    entry.openMinutes = openByHour[entry.hour]!;
    entry.bookedMinutes = bookedByHour[entry.hour]!;
  }
  for (const b of input.booked) {
    if (b.startsAt < input.from || b.startsAt >= input.to) continue;
    result.byHour[Math.floor(localTime(b.startsAt, timeZone).minutes / 60)]!.bookings += 1;
  }
  return result;
}
