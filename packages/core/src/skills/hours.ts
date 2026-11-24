import { z } from 'zod';

/**
 * Opening hours (EC-F09): a weekly table, holidays and special days, in the business's time
 * zone. Computed by code, never by the AI: the `get_store_hours` tool and the handoff messages
 * ("our team is back at 10:00") both read them from here.
 *
 * Times are local wall-clock times. An interval whose end comes before its start runs past
 * midnight ("18:00"–"02:00", EC-F09's overnight hours). "24:00" ends a day.
 */

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Day = (typeof DAYS)[number];

export const DAY_NAMES: Record<Day, string> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const Interval = z
  .tuple([z.string().regex(TIME, 'a time like 09:30'), z.string().regex(TIME, 'a time like 19:00')])
  .refine(([start, end]) => start !== end && start !== '24:00', 'start and end must differ');

const DayDate = z
  .string()
  .regex(DATE, 'a date like 2026-11-08')
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), 'a real date');

export const OpeningHours = z
  .object({
    /** IANA time zone; the account's own when missing. */
    timezone: z.string().max(64).refine(isTimeZone, 'a time zone like Asia/Kolkata').optional(),
    /** Missing days are closed. Up to 4 intervals a day (a lunch break, an evening shift). */
    weekly: z
      .object(Object.fromEntries(DAYS.map((day) => [day, z.array(Interval).max(4).optional()])))
      .strict(),
    /** Closed all day. */
    holidays: z
      .array(z.object({ date: DayDate, name: z.string().trim().min(1).max(80).optional() }))
      .max(400)
      .default([]),
    /** Different hours on one date; an empty list means closed. Wins over holidays. */
    special: z
      .array(
        z.object({
          date: DayDate,
          hours: z.array(Interval).max(4),
          name: z.string().trim().min(1).max(80).optional(),
        }),
      )
      .max(400)
      .default([]),
  })
  .strict();
export type OpeningHours = z.output<typeof OpeningHours>;

const MINUTES_PER_DAY = 1_440;

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** "18:00"–"02:00" → [1080, 1560]: minutes from the start of the day, past 1440 when overnight. */
function span([start, end]: readonly [string, string]): [number, number] {
  const from = minutesOf(start);
  const to = minutesOf(end);
  return [from, to <= from ? to + MINUTES_PER_DAY : to];
}

export const formatMinutes = (minutes: number) => {
  const m = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  if (minutes === MINUTES_PER_DAY) return '24:00';
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

const dayIndex = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
export const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
export const dayOf = (date: string): Day =>
  DAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;

/** An instant as the business's clock shows it. */
export function wallClock(instant: Date, timeZone: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    minutes: Number(part('hour')) * 60 + Number(part('minute')),
  };
}

interface DayPlan {
  spans: [number, number][];
  /** A holiday's or special day's name. */
  name?: string;
  holiday: boolean;
}

export function planFor(hours: OpeningHours, date: string): DayPlan {
  const special = hours.special.find((s) => s.date === date);
  if (special) return { spans: special.hours.map(span), name: special.name, holiday: false };
  const holiday = hours.holidays.find((h) => h.date === date);
  if (holiday) return { spans: [], name: holiday.name, holiday: true };
  const weekly = hours.weekly as Partial<Record<Day, [string, string][]>>;
  return { spans: (weekly[dayOf(date)] ?? []).map(span), holiday: false };
}

/** "10:00–14:00, 17:00–21:00", "18:00–02:00 (overnight)" or "closed". */
export function describeSpans(spans: [number, number][]): string {
  if (spans.length === 0) return 'closed';
  return [...spans]
    .sort((a, b) => a[0] - b[0])
    .map(([from, to]) =>
      from === 0 && to === MINUTES_PER_DAY
        ? 'open all day'
        : `${formatMinutes(from)}–${formatMinutes(to)}${to > MINUTES_PER_DAY ? ' (overnight)' : ''}`,
    )
    .join(', ');
}

export interface OpenState {
  open: boolean;
  /** While open: when the current opening started and ends, on the business's clock. */
  since?: { date: string; minutes: number };
  closesAt?: { date: string; minutes: number };
  /** While closed: the next opening within two weeks, if any. */
  nextOpening?: { date: string; minutes: number };
}

/** Open or closed at `instant`, and the opening it's in (or the next one). */
export function openState(hours: OpeningHours, instant: Date, timeZone: string): OpenState {
  const now = wallClock(instant, timeZone);
  const today = dayIndex(now.date);
  const at = today * MINUTES_PER_DAY + now.minutes;
  // Yesterday's overnight hours can still be running; look two weeks ahead for the next one.
  for (let offset = -1; offset <= 14; offset += 1) {
    const date = addDays(now.date, offset);
    const base = dayIndex(date) * MINUTES_PER_DAY;
    for (const [from, to] of [...planFor(hours, date).spans].sort((a, b) => a[0] - b[0])) {
      const start = base + from;
      const end = base + to;
      if (start <= at && at < end) {
        return {
          open: true,
          since: { date, minutes: from },
          closesAt: {
            date: to >= MINUTES_PER_DAY ? addDays(date, 1) : date,
            minutes: to >= MINUTES_PER_DAY ? to - MINUTES_PER_DAY : to,
          },
        };
      }
      if (start > at) return { open: false, nextOpening: { date, minutes: from } };
    }
  }
  return { open: false };
}

/** Minutes the business has been open since `since` (an instant), up to `instant`. */
export function openMinutesSince(
  hours: OpeningHours,
  since: Date,
  instant: Date,
  timeZone: string,
): number {
  const state = openState(hours, instant, timeZone);
  if (!state.open || !state.since) return 0;
  const start = wallClock(since, timeZone);
  const now = wallClock(instant, timeZone);
  const startAt = dayIndex(start.date) * MINUTES_PER_DAY + start.minutes;
  const openedAt = dayIndex(state.since.date) * MINUTES_PER_DAY + state.since.minutes;
  const nowAt = dayIndex(now.date) * MINUTES_PER_DAY + now.minutes;
  return Math.max(0, nowAt - Math.max(startAt, openedAt));
}

/** What the `get_store_hours` tool tells the AI. Plain facts; the AI phrases them. */
export function hoursReport(
  hours: OpeningHours,
  instant: Date,
  timeZone: string,
  requestedDate?: string,
) {
  const now = wallClock(instant, timeZone);
  const state = openState(hours, instant, timeZone);
  const today = planFor(hours, now.date);
  const day = (date: string) => DAY_NAMES[dayOf(date)];
  const describeDay = (date: string) => {
    const plan = planFor(hours, date);
    const text = describeSpans(plan.spans);
    return plan.name ? `${text} (${plan.name})` : text;
  };
  const weekly = hours.weekly as Partial<Record<Day, [string, string][]>>;
  const upcoming = [
    ...hours.holidays.map((h) => ({ date: h.date, name: h.name ?? 'holiday', hours: 'closed' })),
    ...hours.special.map((s) => ({
      date: s.date,
      name: s.name ?? 'special hours',
      hours: describeSpans(s.hours.map(span)),
    })),
  ]
    .filter((d) => d.date >= now.date && d.date <= addDays(now.date, 30))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 10);
  return {
    timezone: timeZone,
    now: { date: now.date, day: day(now.date), time: formatMinutes(now.minutes) },
    open_now: state.open,
    ...(state.closesAt
      ? {
          closes_at: `${formatMinutes(state.closesAt.minutes)}${state.closesAt.date === now.date ? '' : ` (${day(state.closesAt.date)})`}`,
        }
      : {}),
    today: describeSpans(today.spans) + (today.name ? ` (${today.name})` : ''),
    ...(state.nextOpening
      ? {
          next_opening: {
            date: state.nextOpening.date,
            day: day(state.nextOpening.date),
            time: formatMinutes(state.nextOpening.minutes),
          },
        }
      : {}),
    ...(requestedDate
      ? {
          requested: {
            date: requestedDate,
            day: day(requestedDate),
            hours: describeDay(requestedDate),
          },
        }
      : {}),
    weekly: Object.fromEntries(
      DAYS.map((d) => [DAY_NAMES[d], describeSpans((weekly[d] ?? []).map(span))]),
    ),
    ...(upcoming.length > 0 ? { coming_up: upcoming } : {}),
  };
}

/**
 * The weekly table from a line an owner can type (the command line, until the dashboard):
 * "mon-fri 10:00-19:00; sat 10:00-13:00 14:00-17:00; sun closed". Days are ranges or lists
 * ("mon,wed"), or "daily"; a day not named is closed.
 */
export function parseWeeklyHours(text: string): Partial<Record<Day, [string, string][]>> {
  const weekly: Partial<Record<Day, [string, string][]>> = {};
  const dayAt = (name: string) => {
    const index = DAYS.indexOf(name.slice(0, 3).toLowerCase() as Day);
    if (index < 0) throw new Error(`"${name}" isn't a day (mon … sun)`);
    return index;
  };
  for (const segment of text
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [daysPart = '', ...rest] = segment.split(/\s+/);
    const days = new Set<Day>();
    for (const item of daysPart.split(',')) {
      if (item.toLowerCase() === 'daily') DAYS.forEach((d) => days.add(d));
      else if (item.includes('-')) {
        const [from = '', to = ''] = item.split('-');
        for (let i = dayAt(from); ; i = (i + 1) % 7) {
          days.add(DAYS[i]!);
          if (i === dayAt(to)) break;
        }
      } else days.add(DAYS[dayAt(item)]!);
    }
    const spans =
      rest.length === 1 && rest[0]!.toLowerCase() === 'closed'
        ? []
        : rest.map((part) => {
            const match = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(part);
            if (!match) throw new Error(`"${part}" isn't a time range like 10:00-19:00`);
            const pad = (t: string) => t.padStart(5, '0');
            return [pad(match[1]!), pad(match[2]!)] as [string, string];
          });
    if (rest.length === 0) throw new Error(`"${segment}" needs hours, or "closed"`);
    for (const day of days) weekly[day] = spans;
  }
  return weekly;
}
