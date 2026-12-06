import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, eq, inArray } from 'drizzle-orm';
import type pg from 'pg';
import { getSkillSettings } from '../skills/settings.js';
import * as texts from '../texts.js';
import { bookingFacts, filledTemplate, queueBookingMessage, reachOf } from './notices.js';
import { bookingRules, type BookingRules } from './setup.js';
import { daysBetween, localTime } from './time.js';
import type { Booking } from './views.js';

const { bookings, messages, notifications } = schema;

/**
 * Reminders before a booking (docs/BOOKINGS.md §15), and the owners' email about a request left
 * waiting: the worker's five-minute job. One look across accounts finds the work (IDs only,
 * migration 0031's booking_reminders_work); each piece is then checked again and done inside its
 * own account, the booking locked, so two runs never remind twice.
 *
 * The rules, also in dueReminder below (the same as the SQL, tested on their own):
 *
 * - Two reminders, each the bot's choice: 24 hours before the start ("day"), and the bot's
 *   hours before it ("hours", 2 by default; 0: none). Confirmed bookings from a chat only.
 * - Each goes once: the booking keeps when it was dealt with, and how (sent, or why not).
 * - Never for a booking made less than an hour before the reminder's time: someone who books at
 *   5 pm for tomorrow evening has just read the confirmation.
 * - Never after the start; and once the second reminder's time has come, the first isn't sent
 *   late (after an outage): one reminder, the closer one.
 * - A cancelled booking isn't reminded; a moved one is a new booking, reminded for its new time.
 *
 * A reminder reaches the chat the way the team's notices do (reachOf): any time on Telegram;
 * saved in a web chat for when they open it (no push); on WhatsApp a normal message within 24
 * hours of their last one, else the account's booking_reminder template — or, with none set,
 * not at all ("not reminded", which the dashboard shows).
 */

export type ReminderKind = 'day' | 'hours';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** A reminder isn't sent for a booking made later than this before its time. */
export const REMINDER_MIN_LEAD_MS = HOUR_MS;
/** The owners hear about a request waiting this long for their approval (§15). */
export const APPROVAL_WAIT_MINUTES = 30;

export type ReminderRules = Pick<BookingRules, 'remindDayBefore' | 'remindHoursBefore'>;

/** When a reminder is due for a booking starting at `startsAt`; null when it is switched off. */
export function reminderTime(
  startsAt: Date,
  kind: ReminderKind,
  rules: ReminderRules,
): Date | null {
  if (kind === 'day') {
    return rules.remindDayBefore ? new Date(startsAt.getTime() - 24 * HOUR_MS) : null;
  }
  return rules.remindHoursBefore > 0
    ? new Date(startsAt.getTime() - rules.remindHoursBefore * HOUR_MS)
    : null;
}

/** The facts about a booking the rules look at. */
export interface ReminderState {
  startsAt: Date;
  createdAt: Date;
  dayReminderAt: Date | null;
  hoursReminderAt: Date | null;
}

/**
 * The reminder a confirmed booking is due for now, if any. Pure: the same rules as migration
 * 0031's booking_reminders_work, which finds the candidates.
 */
export function dueReminder(
  booking: ReminderState,
  rules: ReminderRules,
  now: Date,
): ReminderKind | null {
  const at = now.getTime();
  if (at >= booking.startsAt.getTime()) return null;
  const madeEarly = (time: Date) =>
    booking.createdAt.getTime() <= time.getTime() - REMINDER_MIN_LEAD_MS;
  const hours = reminderTime(booking.startsAt, 'hours', rules);
  if (hours && at >= hours.getTime()) {
    // The second reminder's time has come: the first one is no longer sent.
    return booking.hoursReminderAt === null && madeEarly(hours) ? 'hours' : null;
  }
  const day = reminderTime(booking.startsAt, 'day', rules);
  if (day && at >= day.getTime() && booking.dayReminderAt === null && madeEarly(day)) {
    return 'day';
  }
  return null;
}

/** "today" or "tomorrow" on the business's calendar, as the reminder says it. */
async function reminderDay(tx: TenantTx, booking: Booking, now: Date): Promise<texts.ReminderDay> {
  const { timezone } = await getSkillSettings(tx, booking.botId);
  const days = daysBetween(
    localTime(now, timezone).date,
    localTime(booking.startsAt, timezone).date,
  );
  return days === 0 ? 'today' : days === 1 ? 'tomorrow' : 'later';
}

export interface ReminderResult {
  /** It was due and is now dealt with; false: nothing to do (any more). */
  done: boolean;
  outcome?: schema.ReminderOutcome;
  /** The reminder queued in their chat: the caller hands it to the send queue. */
  messageId?: string;
}

/** Sends one reminder of a booking, if it is still due, and notes that it was dealt with. */
export async function remindBooking(
  db: Db,
  tenantId: string,
  bookingId: string,
  kind: ReminderKind,
  now: Date = new Date(),
): Promise<ReminderResult> {
  return withTenant(db, tenantId, async (tx): Promise<ReminderResult> => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.id, bookingId),
          eq(bookings.kind, 'booking'),
          eq(bookings.status, 'confirmed'),
        ),
      )
      .for('update');
    if (!booking?.conversationId) return { done: false };
    if (dueReminder(booking, await bookingRules(tx, booking.botId), now) !== kind) {
      return { done: false };
    }
    const reach = await reachOf(tx, booking, 'booking_reminder', now);
    let messageId: string | undefined;
    if (reach.status === 'text' || reach.status === 'template') {
      const day = await reminderDay(tx, booking, now);
      const template = reach.template
        ? await filledTemplate(tx, booking, reach.template, (lang, facts) => ({
            parameters: texts.bookingReminderParameters(lang, facts, day),
            text: texts.bookingReminder(lang, facts, day),
          }))
        : undefined;
      let text = template?.text ?? '';
      if (reach.status === 'text') {
        const lang = texts.languageOf(reach.chat.languageCode);
        text = texts.bookingReminder(lang, await bookingFacts(tx, booking, lang), day);
      }
      messageId = await queueBookingMessage(tx, booking, reach.chat, {
        text,
        ...(template ? { template } : {}),
      });
    }
    const outcome: schema.ReminderOutcome = messageId
      ? 'sent'
      : reach.status === 'no_template'
        ? 'no_template'
        : 'not_allowed';
    await tx
      .update(bookings)
      .set(
        kind === 'day'
          ? { dayReminderAt: now, dayReminder: outcome, dayReminderMessageId: messageId ?? null }
          : {
              hoursReminderAt: now,
              hoursReminder: outcome,
              hoursReminderMessageId: messageId ?? null,
            },
      )
      .where(eq(bookings.id, booking.id));
    return { done: true, outcome, ...(messageId ? { messageId } : {}) };
  });
}

/**
 * A request has waited 30 minutes for approval: the owners hear by email, through the outbox
 * (housekeeping sends it), once — the booking remembers, and the outbox takes one per booking.
 */
export async function alertWaitingApproval(
  db: Db,
  tenantId: string,
  bookingId: string,
  now: Date = new Date(),
): Promise<boolean> {
  return withTenant(db, tenantId, async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(and(eq(bookings.id, bookingId), eq(bookings.status, 'pending_approval')))
      .for('update');
    if (!booking || booking.approvalAlertedAt) return false;
    if (booking.createdAt.getTime() > now.getTime() - APPROVAL_WAIT_MINUTES * MINUTE_MS) {
      return false;
    }
    await tx
      .insert(notifications)
      .values({ tenantId, botId: booking.botId, kind: 'booking_waiting', subjectId: booking.id })
      .onConflictDoNothing();
    await tx.update(bookings).set({ approvalAlertedAt: now }).where(eq(bookings.id, booking.id));
    return true;
  });
}

/** How a reminder's message is doing, for the dashboard: by the message's ID. */
export interface ReminderDelivery {
  status: string;
  /** Why it failed or was cancelled (the send queue's code: template_error, window_closed…). */
  error: string | null;
  /** It went as a WhatsApp template. */
  template: boolean;
}

/** The reminders' messages of these bookings, as they are now (a deleted one isn't there). */
export async function reminderDeliveries(
  tx: TenantTx,
  rows: readonly Pick<Booking, 'dayReminderMessageId' | 'hoursReminderMessageId'>[],
): Promise<Map<string, ReminderDelivery>> {
  const ids = rows.flatMap((r) =>
    [r.dayReminderMessageId, r.hoursReminderMessageId].filter((id): id is string => id !== null),
  );
  const found = new Map<string, ReminderDelivery>();
  if (ids.length === 0) return found;
  const sent = await tx
    .select({
      id: messages.id,
      status: messages.status,
      error: messages.errorCode,
      payload: messages.payload,
    })
    .from(messages)
    .where(inArray(messages.id, ids));
  for (const m of sent) {
    found.set(m.id, {
      status: m.status,
      error: m.status === 'failed' || m.status === 'cancelled' ? m.error : null,
      template: m.payload.sent_as === 'template',
    });
  }
  return found;
}

export interface BookingRemindersDependencies {
  pool: pg.Pool;
  db: Db;
  logger: { warn(obj: object, msg?: string): void };
}

export interface BookingRemindersResult {
  /** Reminders queued in customers' chats. */
  reminded: number;
  /** Reminders dealt with that couldn't go (no template, the chat can't take one now). */
  notReminded: number;
  /** Requests the owners were told have waited for approval. */
  alerted: number;
  /** Messages for the send queue. */
  sends: { tenantId: string; messageId: string }[];
}

export async function runBookingReminders(
  deps: BookingRemindersDependencies,
  options: { onlyTenants?: readonly string[]; limit?: number; now?: () => Date } = {},
): Promise<BookingRemindersResult> {
  const { rows } = await deps.pool.query<{ kind: string; tenant_id: string; id: string }>(
    // Some accounts only (tests share a database): filtered before the limit.
    'SELECT kind, tenant_id, id FROM booking_reminders_work($1, $2::uuid[])',
    [options.limit ?? 200, options.onlyTenants ? [...options.onlyTenants] : null],
  );
  const done: BookingRemindersResult = { reminded: 0, notReminded: 0, alerted: 0, sends: [] };
  for (const row of rows) {
    const now = options.now?.() ?? new Date();
    try {
      if (row.kind === 'day' || row.kind === 'hours') {
        const result = await remindBooking(deps.db, row.tenant_id, row.id, row.kind, now);
        if (!result.done) continue;
        if (result.messageId) {
          done.reminded += 1;
          done.sends.push({ tenantId: row.tenant_id, messageId: result.messageId });
        } else {
          done.notReminded += 1;
        }
      } else if (row.kind === 'waiting') {
        if (await alertWaitingApproval(deps.db, row.tenant_id, row.id, now)) done.alerted += 1;
      }
    } catch (err) {
      // IDs only: the next run tries again.
      deps.logger.warn({ err, kind: row.kind, id: row.id }, 'booking reminders step failed');
    }
  }
  return done;
}
