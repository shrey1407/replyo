import { schema, type TenantTx } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { replyRule } from '../inbox/inbox.js';
import { queueReply } from '../outbound/queue.js';
import { formatRupees } from '../skills/csv-table.js';
import { getSkillSettings } from '../skills/settings.js';
import type { BookingNotice } from '../skills/tool.js';
import * as texts from '../texts.js';
import { bookingRules } from './setup.js';
import { momentText, whenText } from './time.js';
import type { Booking } from './views.js';

const { bookingResources, bookings, bots, channels, contacts, conversations, tenants } = schema;

/**
 * What a customer reads about their booking (docs/BOOKINGS.md §6, §8): code's fixed texts
 * (texts.ts), filled from the booking itself — its service, its time on the business's clock, its
 * price — never from anything the AI wrote.
 *
 * - In the chat's own reply: the summary to say yes to, the confirmation, "waiting for approval"
 *   (bookingTexts, from the turn's effects).
 * - When the team approves, declines or cancels (or nobody approved in time): a message in the
 *   customer's chat, if the app allows one now — WhatsApp only within 24 hours of their last
 *   message (replyRule, as the inbox follows). Otherwise the booking says "customer not told"
 *   (customer_notified false), and the dashboard asks the team to call them.
 */

export type CustomerNotice =
  { kind: 'approved' } | { kind: 'declined' } | { kind: 'cancelled'; reason?: string };

/** The facts every booking text uses, in a language. */
export async function bookingFacts(
  tx: TenantTx,
  booking: Booking,
  lang: texts.Lang,
): Promise<texts.BookingFacts> {
  const [row] = await tx
    .select({ resource: bookingResources.name, business: bots.name })
    .from(bookingResources)
    .innerJoin(bots, eq(bots.id, bookingResources.botId))
    .where(eq(bookingResources.id, booking.resourceId));
  const { timezone } = await getSkillSettings(tx, booking.botId);
  return {
    business: row?.business ?? '',
    reference: booking.reference ?? '',
    service: booking.serviceName ?? '',
    when: whenText(lang, booking.startsAt, booking.endsAt, timezone),
    resource: row?.resource ?? '',
    ...(booking.pricePaise ? { price: formatRupees(booking.pricePaise) } : {}),
    ...(booking.customerName ? { name: booking.customerName } : {}),
    ...(booking.customerPhone && !booking.phoneVerified ? { phone: booking.customerPhone } : {}),
  };
}

/**
 * Code's text for each booking a turn's tools held, confirmed or moved, in order, read from the
 * booking as it is now. A hold that is no longer held (a newer hold replaced it) says nothing.
 */
export async function bookingTexts(
  tx: TenantTx,
  notices: readonly BookingNotice[],
  lang: texts.Lang,
  now: Date = new Date(),
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  // The latest word on each booking: a hold confirmed in the same turn says "booked" once.
  for (const notice of [...notices].reverse()) {
    if (seen.has(notice.bookingId)) continue;
    seen.add(notice.bookingId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, notice.bookingId));
    if (!booking) continue;
    const facts = await bookingFacts(tx, booking, lang);
    const rules = await bookingRules(tx, booking.botId);
    const moved = notice.kind === 'moved';
    if (notice.kind === 'held') {
      if (booking.status === 'held') out.push(texts.bookingHeld(lang, facts, rules.holdMinutes));
    } else if (booking.status === 'confirmed') {
      const { timezone } = await getSkillSettings(tx, booking.botId);
      const deadline = new Date(booking.startsAt.getTime() - rules.cancelDeadlineMinutes * 60_000);
      out.push(
        texts.bookingConfirmed(lang, facts, {
          moved,
          ...(deadline > now ? { changeUntil: momentText(lang, deadline, timezone) } : {}),
        }),
      );
    } else if (booking.status === 'pending_approval') {
      out.push(texts.bookingPending(lang, facts, { moved }));
    }
  }
  return out.reverse();
}

/** The chat a booking was made in, and whether a message may go to it now. */
async function chatOf(tx: TenantTx, conversationId: string) {
  const [row] = await tx
    .select({
      conversationId: conversations.id,
      channelId: conversations.channelId,
      lastInboundAt: conversations.lastInboundAt,
      channelType: channels.type,
      channelStatus: channels.status,
      blockedAt: contacts.blockedAt,
      optedOutAt: contacts.optedOutAt,
      languageCode: contacts.languageCode,
      account: { status: tenants.status, closesAt: tenants.closesAt },
    })
    .from(conversations)
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .innerJoin(tenants, eq(tenants.id, conversations.tenantId))
    .where(eq(conversations.id, conversationId));
  return row;
}

/**
 * Tells the customer, in their own chat, what the team (or the clock) did to their booking — if
 * the app allows a message now, and they haven't turned automated messages off. Records whether
 * they were told; returns the queued message, which the caller hands to the send queue once the
 * transaction commits.
 */
export async function tellCustomer(
  tx: TenantTx,
  booking: Booking,
  notice: CustomerNotice,
): Promise<{ booking: Booking; messageId?: string }> {
  const chat = booking.conversationId ? await chatOf(tx, booking.conversationId) : undefined;
  const allowed =
    chat !== undefined &&
    chat.optedOutAt === null &&
    replyRule({
      channelType: chat.channelType,
      channelStatus: chat.channelStatus,
      blockedAt: chat.blockedAt,
      lastInboundAt: chat.lastInboundAt,
      account: chat.account,
    }).allowed;
  let messageId: string | undefined;
  if (chat && allowed) {
    const lang = texts.languageOf(chat.languageCode);
    const facts = await bookingFacts(tx, booking, lang);
    const text =
      notice.kind === 'approved'
        ? texts.bookingApproved(lang, facts)
        : notice.kind === 'declined'
          ? texts.bookingDeclined(lang, facts)
          : texts.bookingCancelledByBusiness(lang, facts, notice.reason);
    // In the conversation, as the business: the AI reads it as part of the chat later.
    messageId = await queueReply(tx, {
      tenantId: booking.tenantId,
      conversationId: chat.conversationId,
      channelId: chat.channelId,
      text,
      purpose: 'conversation',
      author: 'system',
    });
    await tx
      .update(conversations)
      .set({ lastMessageAt: new Date() })
      .where(eq(conversations.id, chat.conversationId));
  }
  const [updated] = await tx
    .update(bookings)
    .set({ customerNotified: allowed })
    .where(eq(bookings.id, booking.id))
    .returning();
  return { booking: updated!, ...(messageId ? { messageId } : {}) };
}
