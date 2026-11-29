import { addDays, dayOf, DAYS } from '../skills/hours.js';

/**
 * Bookings' clock (docs/BOOKINGS.md §4): a business's local dates and times, turned into instants
 * and back, and written for people ("Sat 30 Nov, 6–7 pm"). Times are always the bot's time zone
 * (its opening hours' own, else the account's).
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
export const MINUTES_PER_DAY = 1_440;

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Making a formatter costs far more than using one: one per time zone, kept. */
function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** An instant as the business's clock shows it: the date, and minutes since its midnight. */
export function localTime(instant: Date, timeZone: string): { date: string; minutes: number } {
  const parts = partsFormatter(timeZone).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    minutes: (Number(part('hour')) % 24) * 60 + Number(part('minute')),
  };
}

/** How many minutes the business's clock is ahead of UTC at `ms`. */
function offsetMinutes(ms: number, timeZone: string): number {
  // Whole minutes: the local clock is read without seconds.
  const at = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  const { date, minutes } = localTime(new Date(at), timeZone);
  return Math.round((Date.parse(`${date}T00:00:00Z`) + minutes * MINUTE_MS - at) / MINUTE_MS);
}

/**
 * The instant the business's clock shows `minutes` after midnight starting `date` (past 1,440
 * runs into the next days). A time a clock change skips (summer time; never in India) comes out
 * an hour off, either side.
 */
export function instantOf(date: string, minutes: number, timeZone: string): Date {
  const naive = Date.parse(`${date}T00:00:00Z`) + minutes * MINUTE_MS;
  const first = naive - offsetMinutes(naive, timeZone) * MINUTE_MS;
  return new Date(naive - offsetMinutes(first, timeZone) * MINUTE_MS);
}

/**
 * `instantOf` for many times in a row (finding slots): a day whose clock doesn't change keeps one
 * offset, worked out once.
 */
export function zonedClock(timeZone: string): (date: string, minutes: number) => Date {
  const steady = new Map<string, number | null>();
  const offsetOn = (date: string) => {
    let offset = steady.get(date);
    if (offset === undefined) {
      const start = instantOf(date, 0, timeZone).getTime();
      const next = instantOf(addDays(date, 1), 0, timeZone).getTime();
      offset = next - start === DAY_MS ? offsetMinutes(start, timeZone) : null;
      steady.set(date, offset);
    }
    return offset;
  };
  return (date, minutes) => {
    const shift = Math.floor(minutes / MINUTES_PER_DAY);
    const day = shift === 0 ? date : addDays(date, shift);
    const rest = minutes - shift * MINUTES_PER_DAY;
    const offset = offsetOn(day);
    return offset === null
      ? instantOf(day, rest, timeZone)
      : new Date(Date.parse(`${day}T00:00:00Z`) + (rest - offset) * MINUTE_MS);
  };
}

/** Whole days from `a` to `b` (dates, YYYY-MM-DD). */
export const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

export type Lang = 'en' | 'hi';

const EN_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const EN_LONG_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const HI_DAYS = ['सोम', 'मंगल', 'बुध', 'गुरु', 'शुक्र', 'शनि', 'रवि'];
const EN_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const EN_LONG_MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const HI_MONTHS = [
  'जनवरी',
  'फ़रवरी',
  'मार्च',
  'अप्रैल',
  'मई',
  'जून',
  'जुलाई',
  'अगस्त',
  'सितंबर',
  'अक्टूबर',
  'नवंबर',
  'दिसंबर',
];

const weekday = (date: string) => DAYS.indexOf(dayOf(date));
const monthOf = (date: string) => Number(date.slice(5, 7)) - 1;
const dayNumber = (date: string) => Number(date.slice(8, 10));

/** "Sat 30 Nov" (en) or "शनि 30 नवंबर" (hi). */
export function dayLabel(lang: Lang, date: string): string {
  return lang === 'hi'
    ? `${HI_DAYS[weekday(date)]} ${dayNumber(date)} ${HI_MONTHS[monthOf(date)]}`
    : `${EN_DAYS[weekday(date)]} ${dayNumber(date)} ${EN_MONTHS[monthOf(date)]}`;
}

/** 18:30 → { hour: 6, minute: ":30", half: "pm" }. */
function twelveHour(minutes: number) {
  const m = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hour24 = Math.floor(m / 60);
  const minute = m % 60;
  return {
    hour24,
    text: `${hour24 % 12 === 0 ? 12 : hour24 % 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''}`,
    half: hour24 < 12 ? 'am' : 'pm',
  };
}

/** The part of the day a Hindi time is said with: सुबह, दोपहर, शाम or रात. */
function hindiPeriod(hour24: number): string {
  if (hour24 >= 4 && hour24 < 12) return 'सुबह';
  if (hour24 >= 12 && hour24 < 16) return 'दोपहर';
  if (hour24 >= 16 && hour24 < 20) return 'शाम';
  return 'रात';
}

/** "6–7 pm", "11 am–12:30 pm" (en); "शाम 6–7 बजे", "सुबह 11 – दोपहर 12:30 बजे" (hi). */
export function timeRange(lang: Lang, startMinutes: number, endMinutes: number): string {
  const from = twelveHour(startMinutes);
  const to = twelveHour(endMinutes);
  if (lang === 'hi') {
    const [p, q] = [hindiPeriod(from.hour24), hindiPeriod(to.hour24)];
    return p === q ? `${p} ${from.text}–${to.text} बजे` : `${p} ${from.text} – ${q} ${to.text} बजे`;
  }
  return from.half === to.half
    ? `${from.text}–${to.text} ${to.half}`
    : `${from.text} ${from.half}–${to.text} ${to.half}`;
}

/** "6:30 pm" (en) or "शाम 6:30 बजे" (hi). */
export function clockTime(lang: Lang, minutes: number): string {
  const at = twelveHour(minutes);
  return lang === 'hi' ? `${hindiPeriod(at.hour24)} ${at.text} बजे` : `${at.text} ${at.half}`;
}

/** A booking's time for people: "Sat 30 Nov, 6–7 pm", in the business's time zone. */
export function whenText(lang: Lang, startsAt: Date, endsAt: Date, timeZone: string): string {
  const start = localTime(startsAt, timeZone);
  const end = localTime(endsAt, timeZone);
  return `${dayLabel(lang, start.date)}, ${timeRange(lang, start.minutes, end.minutes)}`;
}

/** An instant for people: "Sat 30 Nov, 4 pm". */
export function momentText(lang: Lang, instant: Date, timeZone: string): string {
  const at = localTime(instant, timeZone);
  return `${dayLabel(lang, at.date)}, ${clockTime(lang, at.minutes)}`;
}

/** What the AI is told the time is (it works out "kal", "Saturday" from it). */
export function clockLine(now: Date, timeZone: string): string {
  const at = localTime(now, timeZone);
  const date = at.date;
  return `${EN_LONG_DAYS[weekday(date)]} ${dayNumber(date)} ${EN_LONG_MONTHS[monthOf(date)]} ${date.slice(0, 4)} (${date}), ${clockTime('en', at.minutes)}, ${timeZone}`;
}
