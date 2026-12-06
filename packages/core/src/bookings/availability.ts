import { schema } from '@replyo/db';
import { addDays, planFor, type OpeningHours } from '../skills/hours.js';
import { daysBetween, localTime, MINUTES_PER_DAY, zonedClock } from './time.js';

/**
 * Which slots are free (docs/BOOKINGS.md §4). A pure function — inputs in, slots out — so the
 * rules are tested on their own (bookings-availability.test.ts) and the chat and the dashboard
 * can't disagree:
 *
 * 1. each resource's open spans for each date (its own hours, else the bot's), from
 *    core/skills/hours.ts: holidays, special days, overnight spans. Spans that touch (a day open
 *    until 24:00 and the next from 00:00) are one span;
 * 2. a candidate start every `stepMinutes` from each span's opening, where start + duration fits
 *    inside the span (the buffer may run past closing: cleaning up after the last slot is fine);
 * 3. no start before now + the minimum notice, nor on or after the day `windowDays` from today;
 * 4. no start whose busy range [start, start + duration + buffer) overlaps a booking that keeps
 *    the resource busy, or a block. A hold whose time has passed doesn't count;
 * 5. several resources free at once are one slot for the customer; the booking takes the
 *    resource with the fewest bookings that day (ties: by name).
 */

const MINUTE_MS = 60_000;

export interface SlotService {
  durationMinutes: number;
  stepMinutes: number;
  bufferMinutes: number;
}

export interface SlotResource {
  id: string;
  name: string;
  /** Its own opening hours, else the bot's. None at all: it is never open. */
  hours: OpeningHours | undefined;
}

/** A booking or block that may keep a resource busy. */
export interface BusyBooking {
  resourceId: string;
  kind: (typeof schema.BOOKING_KINDS)[number];
  status: schema.BookingStatus;
  startsAt: Date;
  busyUntil: Date;
  holdExpiresAt: Date | null;
}

export interface AvailabilityInput {
  now: Date;
  /** The bot's time zone: dates, opening hours and "today" are all on its clock. */
  timeZone: string;
  service: SlotService;
  resources: readonly SlotResource[];
  /** The business's dates to look at (YYYY-MM-DD), both included. */
  from: string;
  to: string;
  minNoticeMinutes: number;
  /** How many days ahead, today included; null: no limit (the team's own bookings). */
  windowDays: number | null;
  busy: readonly BusyBooking[];
  /** Leave bookings out of it: tells "taken" from "closed" when a slot has gone. */
  ignoreBusy?: boolean;
}

/** A free start on one resource. */
export interface ResourceSlot {
  resourceId: string;
  startsAt: Date;
  endsAt: Date;
  /** The end plus the service's buffer. */
  busyUntil: Date;
  /** The business's date and minutes after midnight of the start. */
  date: string;
  minutes: number;
}

/** A free start as the customer sees it: one slot, whichever resources can take it. */
export interface Slot {
  startsAt: Date;
  endsAt: Date;
  busyUntil: Date;
  date: string;
  minutes: number;
  /** Best first: the fewest bookings that day, then by name. */
  resourceIds: string[];
}

const BUSY = new Set<string>(schema.BUSY_STATUSES);

/** Keeps its resource busy now: held (and not yet run out), waiting for approval, confirmed. */
export function keepsBusy(
  booking: Pick<BusyBooking, 'status' | 'holdExpiresAt'>,
  now: Date,
): boolean {
  if (!BUSY.has(booking.status)) return false;
  return booking.status !== 'held' || (booking.holdExpiresAt?.getTime() ?? 0) > now.getTime();
}

/**
 * A resource's open spans from `first` to `last` (dates, both included), in minutes after
 * midnight of `base`, sorted, with spans that overlap or touch made one. (Reports use it too:
 * occupancy.ts.)
 */
export function openSpans(
  hours: OpeningHours,
  base: string,
  first: string,
  last: string,
): [number, number][] {
  const spans: [number, number][] = [];
  for (let date = first; date <= last; date = addDays(date, 1)) {
    const offset = daysBetween(base, date) * MINUTES_PER_DAY;
    for (const [from, to] of planFor(hours, date).spans) spans.push([offset + from, offset + to]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

/** Every free start, resource by resource, earliest first (the dashboard's "add booking"). */
export function freeSlotsByResource(input: AvailabilityInput): ResourceSlot[] {
  const { now, timeZone, service } = input;
  if (input.to < input.from) return [];
  // The day before: its overnight hours run into the first date. The day after: a slot late on
  // the last date may need the next day's opening to fit.
  const base = addDays(input.from, -1);
  const lastIndex = daysBetween(base, input.to);
  const clock = zonedClock(timeZone);
  const earliest = now.getTime() + input.minNoticeMinutes * MINUTE_MS;
  const today = localTime(now, timeZone).date;
  const latest =
    input.windowDays === null ? Infinity : clock(addDays(today, input.windowDays), 0).getTime();
  const duration = service.durationMinutes * MINUTE_MS;
  const busyFor = service.bufferMinutes * MINUTE_MS + duration;

  const slots: ResourceSlot[] = [];
  for (const resource of input.resources) {
    if (!resource.hours) continue;
    const busy = input.ignoreBusy
      ? []
      : input.busy.filter((b) => b.resourceId === resource.id && keepsBusy(b, now));
    // A start the clock skips (summer time) comes out as an earlier start: never twice.
    let previous = -Infinity;
    for (const [open, close] of openSpans(resource.hours, base, base, addDays(input.to, 1))) {
      for (let at = open; at + service.durationMinutes <= close; at += service.stepMinutes) {
        const day = Math.floor(at / MINUTES_PER_DAY);
        if (day > lastIndex) break;
        if (day < 1) continue;
        const startsAt = clock(base, at);
        const start = startsAt.getTime();
        if (start <= previous) continue;
        previous = start;
        if (start < earliest || start >= latest) continue;
        const busyUntil = start + busyFor;
        if (busy.some((b) => b.startsAt.getTime() < busyUntil && b.busyUntil.getTime() > start)) {
          continue;
        }
        slots.push({
          resourceId: resource.id,
          startsAt,
          endsAt: new Date(start + duration),
          busyUntil: new Date(busyUntil),
          date: addDays(base, day),
          minutes: at - day * MINUTES_PER_DAY,
        });
      }
    }
  }
  return slots.sort(
    (a, b) =>
      a.startsAt.getTime() - b.startsAt.getTime() || a.resourceId.localeCompare(b.resourceId),
  );
}

/** Every free start as customers see it: one per time, its resources best first. */
export function freeSlots(input: AvailabilityInput): Slot[] {
  const perResource = freeSlotsByResource(input);
  // Bookings per resource per day (on the business's clock), for "the fewest that day".
  const load = new Map<string, number>();
  for (const b of input.busy) {
    if (b.kind !== 'booking' || !keepsBusy(b, input.now)) continue;
    const key = `${b.resourceId} ${localTime(b.startsAt, input.timeZone).date}`;
    load.set(key, (load.get(key) ?? 0) + 1);
  }
  const names = new Map(input.resources.map((r) => [r.id, r.name]));
  const byStart = new Map<number, Slot>();
  for (const slot of perResource) {
    const key = slot.startsAt.getTime();
    const found = byStart.get(key);
    if (found) found.resourceIds.push(slot.resourceId);
    else byStart.set(key, { ...slot, resourceIds: [slot.resourceId] });
  }
  const loadOf = (resourceId: string, date: string) => load.get(`${resourceId} ${date}`) ?? 0;
  const slots = [...byStart.values()];
  for (const slot of slots) {
    slot.resourceIds.sort(
      (a, b) =>
        loadOf(a, slot.date) - loadOf(b, slot.date) ||
        (names.get(a) ?? '').localeCompare(names.get(b) ?? '', 'en', { numeric: true }) ||
        a.localeCompare(b),
    );
  }
  return slots.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/**
 * Whether [startsAt, startsAt + minutes) lies inside one open span of these hours — for a
 * booking the team types in at any minute, off the slot grid ("outside_hours" otherwise).
 */
export function withinHours(
  hours: OpeningHours | undefined,
  timeZone: string,
  startsAt: Date,
  minutes: number,
): boolean {
  if (!hours) return false;
  const start = localTime(startsAt, timeZone);
  const base = addDays(start.date, -1);
  const from = MINUTES_PER_DAY + start.minutes;
  const to = from + minutes;
  return openSpans(hours, base, base, addDays(start.date, 2)).some(
    ([open, close]) => open <= from && to <= close,
  );
}

/** Morning, afternoon or evening, as people say it: when a slot starts on the business's clock. */
export type TimeOfDay = 'morning' | 'afternoon' | 'evening' | 'any';

/**
 * The part of the day a start is in. Midnight to 4 am is the night before ("Saturday night" at a
 * turf open till 2 am), so it is none of the three: those slots show only for "any time".
 */
export function partOfDay(minutes: number): Exclude<TimeOfDay, 'any'> | 'night' {
  if (minutes < 4 * 60) return 'night';
  if (minutes < 12 * 60) return 'morning';
  if (minutes < 17 * 60) return 'afternoon';
  return 'evening';
}
