import { schema, type TenantTx } from '@replyo/db';
import { and, eq } from 'drizzle-orm';
import type { BookingEmailFacts } from '../mail.js';
import { formatRupees } from '../skills/csv-table.js';
import { getSkillSettings } from '../skills/settings.js';
import { bookingRules } from './setup.js';
import { momentText, whenText } from './time.js';

const { bookingPayments, bookingResources, bookings, bots } = schema;

/**
 * What an owner's email about a booking says (docs/BOOKINGS.md §8), read when it is sent, from
 * the booking itself: the outbox row keeps only the booking's ID, so nothing personal is copied
 * there. Undefined when there is nothing left to tell about (the bot was deleted).
 */
export async function bookingEmailFacts(
  tx: TenantTx,
  notification: { subjectId: string },
): Promise<BookingEmailFacts | undefined> {
  const [row] = await tx
    .select({ booking: bookings, resource: bookingResources.name, bot: bots })
    .from(bookings)
    .innerJoin(bookingResources, eq(bookingResources.id, bookings.resourceId))
    .innerJoin(bots, eq(bots.id, bookings.botId))
    .where(and(eq(bookings.id, notification.subjectId), eq(bookings.kind, 'booking')));
  if (!row || row.bot.deletedAt) return undefined;
  const { booking } = row;
  const { timezone } = await getSkillSettings(tx, booking.botId);
  const when = (b: { startsAt: Date; endsAt: Date }) =>
    `${whenText('en', b.startsAt, b.endsAt, timezone)} (${timezone})`;
  const [previous] = booking.movedFrom
    ? await tx
        .select({ startsAt: bookings.startsAt, endsAt: bookings.endsAt })
        .from(bookings)
        .where(eq(bookings.id, booking.movedFrom))
    : [];
  // Milestone 2: refunds that kept failing, for the owners' "refund failed" email.
  const failed = await tx
    .select({ amount: bookingPayments.amountPaise, error: bookingPayments.lastError })
    .from(bookingPayments)
    .where(
      and(eq(bookingPayments.bookingId, booking.id), eq(bookingPayments.status, 'refund_failed')),
    );
  // Waiting for approval: declined by itself at its start minus the minimum notice (§3).
  const waiting = booking.status === 'pending_approval';
  const notice = waiting ? (await bookingRules(tx, booking.botId)).minNoticeMinutes : 0;
  const decideBy = new Date(booking.startsAt.getTime() - notice * 60_000);
  return {
    botName: row.bot.name,
    customer: booking.customerName,
    phone: booking.customerPhone,
    phoneVerified: booking.phoneVerified,
    service: booking.serviceName ?? '',
    when: when(booking),
    resource: row.resource,
    reference: booking.reference ?? '',
    ...(booking.pricePaise ? { price: formatRupees(booking.pricePaise) } : {}),
    waiting,
    ...(waiting ? { decideBy: `${momentText('en', decideBy, timezone)} (${timezone})` } : {}),
    ...(previous ? { movedFrom: when(previous) } : {}),
    ...(booking.advancePaise > 0 ? { advance: formatRupees(booking.advancePaise) } : {}),
    ...(failed.length > 0
      ? {
          refundFailed: {
            amount: formatRupees(failed.reduce((sum, p) => sum + p.amount, 0)),
            reason: failed.find((p) => p.error)?.error ?? null,
          },
        }
      : {}),
  };
}
