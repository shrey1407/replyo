import type { ChannelType, Source, Template, Weekday } from './types';

export const TEMPLATES: { value: Template; label: string; description: string }[] = [
  {
    value: 'qa',
    label: 'Q&A bot',
    description: 'Answers questions from your content, and says when it doesn’t know.',
  },
  {
    value: 'support',
    label: 'Customer care',
    description: 'Answers from your content and can hand the chat to your team.',
  },
  {
    value: 'leads',
    label: 'Lead capture',
    description: 'Answers questions and collects names and phone numbers, with consent.',
  },
  {
    value: 'custom',
    label: 'Start from scratch',
    description: 'Your own instructions; may use general knowledge. Not for WhatsApp.',
  },
];

export const templateLabel = (t: Template) => TEMPLATES.find((x) => x.value === t)?.label ?? t;

const CHANNEL_LABELS: Record<ChannelType, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  web: 'Web chat',
};
export const channelLabel = (type: ChannelType) => CHANNEL_LABELS[type];
/** "Telegram @shop_bot", "WhatsApp +91…"; the web chat has no name of its own. */
export const channelName = (c: { type: ChannelType; displayName: string }) =>
  c.type === 'web' ? CHANNEL_LABELS.web : `${CHANNEL_LABELS[c.type]} ${c.displayName}`;

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const when = (iso: string | null | undefined) =>
  iso ? dateTime.format(new Date(iso)) : '—';

/** Millionths of a US dollar, as dollars. */
export const usd = (micro: number) =>
  `$${(micro / 1_000_000).toFixed(micro !== 0 && micro < 10_000 ? 4 : 2)}`;

export function sourceStatus(source: Source): { label: string; tone: string } {
  switch (source.status) {
    case 'pending':
      return { label: 'Waiting to be read', tone: 'warn' };
    case 'processing':
      return { label: 'Reading…', tone: 'accent' };
    case 'ready': {
      const pieces = source.stats.chunks ?? 0;
      return { label: `Ready · ${pieces} ${pieces === 1 ? 'piece' : 'pieces'}`, tone: 'ok' };
    }
    case 'failed':
      return { label: 'Failed', tone: 'bad' };
  }
}

export const KIND_LABELS: Record<Source['kind'], string> = {
  text: 'Text',
  faq: 'Q&A pairs',
  file: 'File',
  website: 'Website',
};

/** A page of a website as people know it: its path ("/offers"), or the address as it is. */
export function pagePath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/**
 * Our own replies are stored as Telegram HTML (bold, links). The dashboard shows them as plain
 * text: an inert parser (no scripts, no loading) only reads the text out, never renders HTML.
 */
export function plainText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent ?? '';
}

const ACTION_WORDS: Record<string, string> = {
  'account.created': 'started the account',
  'account.updated': 'changed the account settings',
  'account.exported': 'exported everything',
  'account.close_scheduled': 'set the account to be deleted',
  'account.kept': 'kept the account (deletion called off)',
  'account.suspended': 'paused the account',
  'account.unsuspended': 'unpaused the account',
  'billing.plan_changed': 'switched plans',
  'billing.cancelled': 'cancelled the plan',
  'member.invited': 'invited someone',
  'member.joined': 'joined the account',
  'member.role_changed': 'changed a role',
  'member.removed': 'removed someone',
  'invitation.revoked': 'cancelled an invitation',
  'bot.created': 'created a bot',
  'bot.updated': 'changed a bot',
  'bot.deleted': 'deleted a bot',
  'content.added': 'added content',
  'content.resynced': 'asked to read content again',
  'content.removed': 'removed content',
  'gap.answered': 'answered a question from the gap list',
  'gap.dismissed': 'dismissed a question from the gap list',
  'channel.connected': 'connected a channel',
  'channel.disconnected': 'disconnected a channel',
  'contact.exported': "exported a person's data",
  'contact.erase_requested': "asked to delete a person's data",
  'contact.erased': "deleted a person's data",
  'web.updated': 'changed where a bot can chat on the web',
  'api_key.created': 'created an API key',
  'api_key.revoked': 'revoked an API key',
  'identity_secret.rotated': 'made a new identity secret',
  'saved_reply.created': 'added a saved reply',
  'saved_reply.updated': 'changed a saved reply',
  'saved_reply.deleted': 'deleted a saved reply',
  'booking_settings.updated': 'changed the booking settings',
  'booking_resource.created': 'added something to book',
  'booking_resource.updated': 'changed something to book',
  'booking_resource.archived': 'removed something to book',
  'booking_service.created': 'added a booking service',
  'booking_service.updated': 'changed a booking service',
  'booking_service.archived': 'removed a booking service',
  'booking.created': 'added a booking',
  'booking_block.created': 'blocked off time',
  'booking.cancelled': 'cancelled a booking',
  'booking.approved': 'approved a booking',
  'booking.declined': 'declined a booking',
  'booking.marked': 'marked how a booking went',
  'booking.refunded': "refunded a booking's advance",
  'booking_payments.connected': 'connected Razorpay for bookings',
  'booking_payments.disconnected': 'disconnected Razorpay for bookings',
  'booking_templates.updated': 'changed the WhatsApp templates for bookings',
};
export const actionWords = (action: string) => ACTION_WORDS[action] ?? action;

/** A circle with initials, in the bot's colour — or its picture. */
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join('') || '?';

/* ───────────── Bookings: money in paise; times on the bot's clock (docs/BOOKINGS.md) ───────────── */

const wholeRupees = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});
const rupeesAndPaise = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Paise as people write rupees: "₹1,200", "₹1,20,000", "₹99.50". */
export const rupees = (paise: number) =>
  (paise % 100 === 0 ? wholeRupees : rupeesAndPaise).format(paise / 100);

/** What someone typed as a price ("1200", "₹1,200", "99.50") in paise; null if it isn't one. */
export function paiseOf(text: string): number | null {
  const cleaned = text.replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '');
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(cleaned)) return null;
  return Math.round(Number(cleaned) * 100);
}

/** Paise as a rupee box shows them, the way paiseOf reads them back: "1200", "99.50". */
export const rupeesInput = (paise: number) =>
  paise % 100 === 0 ? String(paise / 100) : (paise / 100).toFixed(2);

/** 90 → "1 hour 30 minutes", 2880 → "2 days", 0 → "no time". */
export function minutesInWords(total: number): string {
  if (!Number.isFinite(total) || total <= 0) return 'no time';
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = Math.round(total % 60);
  const part = (n: number, one: string) => (n === 0 ? null : `${n} ${one}${n === 1 ? '' : 's'}`);
  return [part(days, 'day'), part(hours, 'hour'), part(minutes, 'minute')]
    .filter(Boolean)
    .join(' ');
}

const WEEKDAYS: Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const MINUTES_PER_DAY = 1440;
const DAY_MS = 86_400_000;

/** "2026-11-30" plus n days, as a date. */
export const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Whole days from one date to another. */
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export const weekdayOf = (date: string): Weekday =>
  WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;

/** A real date written as 2026-11-30. */
export const isDate = (value: string | null | undefined): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  addDays(value, 0) === value;

const zoneFormats = new Map<string, Intl.DateTimeFormat>();
function zoneFormat(timeZone: string): Intl.DateTimeFormat {
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    zoneFormats.set(timeZone, format);
  }
  return format;
}

/** An instant as the bot's clock shows it: its date, and minutes since that day's midnight. */
export function wallClock(
  instant: Date | string | number,
  timeZone: string,
): { date: string; minutes: number } {
  const parts = zoneFormat(timeZone).formatToParts(new Date(instant));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    minutes: (Number(part('hour')) % 24) * 60 + Number(part('minute')),
  };
}

/** The instant the bot's clock shows `minutes` past midnight on `date` (minutes may pass 1440). */
export function instantAt(date: string, minutes: number, timeZone: string): Date {
  const asUtc = Date.parse(`${date}T00:00:00Z`) + minutes * 60_000;
  // The zone's offset at a moment: what its clock shows, less what UTC's does.
  const offset = (at: number) => {
    const shown = wallClock(at, timeZone);
    return Date.parse(`${shown.date}T00:00:00Z`) + shown.minutes * 60_000 - (at - (at % 60_000));
  };
  const first = asUtc - offset(asUtc);
  // Once more from the first guess, for a clock change between the two.
  return new Date(asUtc - offset(first));
}

/** Today's date on the bot's clock. */
export const todayIn = (timeZone: string, now: number = Date.now()) =>
  wallClock(now, timeZone).date;

/** Minutes past the shown day's midnight: below 0 for the day before, past 1440 for the next. */
export function minutesIntoDay(instant: string | number | Date, day: string, timeZone: string) {
  const shown = wallClock(instant, timeZone);
  return daysBetween(day, shown.date) * MINUTES_PER_DAY + shown.minutes;
}

const shortDay = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const longDay = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});
const longDayYear = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** "Sat 30 Nov" */
export const dayLabel = (date: string) =>
  shortDay.format(new Date(`${date}T00:00:00Z`)).replace(',', '');

/** "Saturday 30 November", with the year when it isn't this one. */
export const longDayLabel = (date: string, today?: string) =>
  (today && today.slice(0, 4) !== date.slice(0, 4) ? longDayYear : longDay)
    .format(new Date(`${date}T00:00:00Z`))
    .replace(',', '');

/** Minutes past midnight as "18:30", for time boxes (1440 is "24:00"). */
export function hhmm(minutes: number): string {
  if (minutes === MINUTES_PER_DAY) return '24:00';
  const m = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** "18:30" as minutes past midnight; null if it isn't a time. */
export function minutesOf(time: string): number | null {
  const match = /^([01]\d|2[0-4]):([0-5]\d)$/.exec(time);
  if (!match) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes > MINUTES_PER_DAY ? null : minutes;
}

const halfOf = (minutes: number) =>
  ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY < 720 ? 'am' : 'pm';
const bareClock = (minutes: number) => {
  const m = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hour = Math.floor(m / 60) % 12 || 12;
  return m % 60 === 0 ? String(hour) : `${hour}:${String(m % 60).padStart(2, '0')}`;
};

/** 1110 → "6:30 pm", 720 → "12 pm", 0 → "12 am". */
export const clockLabel = (minutes: number) => `${bareClock(minutes)} ${halfOf(minutes)}`;

/** "6–7 pm", "6:30–7:30 pm", "11 am–1 pm", "11 pm–1 am". */
export function timeRangeLabel(start: number, end: number): string {
  return halfOf(start) === halfOf(end) && end - start < 720
    ? `${bareClock(start)}–${bareClock(end)} ${halfOf(end)}`
    : `${clockLabel(start)}–${clockLabel(end)}`;
}

/** A booking's time as the chat says it, on the bot's clock: "Sat 30 Nov, 6–7 pm". */
export function slotLabel(startsAt: string, endsAt: string, timeZone: string): string {
  const start = wallClock(startsAt, timeZone);
  const end = wallClock(endsAt, timeZone);
  const days = daysBetween(start.date, end.date);
  const length = days * MINUTES_PER_DAY + end.minutes - start.minutes;
  // Past midnight but under a day ("11 pm–1 am") reads as one range; longer names both days.
  if (length < MINUTES_PER_DAY) {
    return `${dayLabel(start.date)}, ${timeRangeLabel(start.minutes, start.minutes + length)}`;
  }
  return `${dayLabel(start.date)}, ${clockLabel(start.minutes)} – ${dayLabel(end.date)}, ${clockLabel(end.minutes)}`;
}

/** One moment on the bot's clock: "Sat 30 Nov, 5:42 pm". */
export function momentLabel(iso: string, timeZone: string): string {
  const at = wallClock(iso, timeZone);
  return `${dayLabel(at.date)}, ${clockLabel(at.minutes)}`;
}
