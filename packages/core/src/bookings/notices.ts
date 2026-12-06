import { schema, type TenantTx } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { replyRule } from '../inbox/inbox.js';
import { queueReply, type MessageTemplate } from '../outbound/queue.js';
import { formatRupees } from '../skills/csv-table.js';
import { getSkillSettings } from '../skills/settings.js';
import type { BookingNotice } from '../skills/tool.js';
import * as texts from '../texts.js';
import { bookingRules } from './setup.js';
import {
  templateFor,
  templateMessage,
  type TemplatePurpose,
  type TemplateSetting,
} from './templates.js';
import { momentText, whenText } from './time.js';
import type { Booking } from './views.js';

const { bookingResources, bookings, bots, channels, contacts, conversations, tenants } = schema;

/**
 * What a customer reads about their booking (docs/BOOKINGS.md §6, §8, §12, §15): code's fixed
 * texts (texts.ts), filled from the booking itself — its service, its time on the business's
 * clock, its price, its advance and payment link — never from anything the AI wrote.
 *
 * - In the chat's own reply: the summary to say yes to, the confirmation, "waiting for approval",
 *   the payment link, what a cancellation does to the advance (bookingTexts, from the turn's
 *   effects).
 * - When the team approves, declines or cancels (or nobody approved in time): a message in the
 *   customer's chat, if the app allows one now — WhatsApp only within 24 hours of their last
 *   message (replyRule, as the inbox follows), or after that the account's `booking_update`
 *   template (§15). Otherwise the booking says "customer not told" (customer_notified false),
 *   and the dashboard asks the team to call them.
 * - When their advance arrives, runs out, or comes back (milestone 2): the same, the template
 *   included, without the "customer not told" mark — that is about the team's own actions.
 * - Reminders before a booking (§15, reminders.ts) reach the chat the same way (reachOf).
 */

export type CustomerNotice =
  | { kind: 'approved' }
  // `refundPaise`: an advance it had paid, refunded in full with it (§11).
  | { kind: 'declined'; refundPaise?: number }
  | { kind: 'cancelled'; reason?: string; refundPaise?: number };

/** What happened to the customer's advance (§12). */
export type PaymentNotice =
  | { kind: 'paid'; amountPaise: number }
  | { kind: 'payment_expired' }
  | {
      kind: 'refunded_slot_taken';
      amountPaise: number;
      /** A few free times of the same service, to pick from instead. */
      freeSlots: { startsAt: Date; endsAt: Date }[];
    }
  | { kind: 'refunded_double'; amountPaise: number }
  | { kind: 'refunded_cancelled'; amountPaise: number };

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

/** How much, where and until when, for a booking waiting for its advance (§12). */
function paymentAsk(lang: texts.Lang, booking: Booking, timezone: string) {
  return {
    advance: formatRupees(booking.advancePaise),
    link: booking.paymentLinkUrl ?? '',
    until: momentText(lang, booking.holdExpiresAt ?? booking.startsAt, timezone),
  };
}

/** Until when a cancellation gets the advance back, while that is still ahead. */
function refundUntil(
  lang: texts.Lang,
  booking: Booking,
  refundDeadlineMinutes: number,
  timezone: string,
  now: Date,
): string | undefined {
  if (booking.advancePaise <= 0) return undefined;
  const until = new Date(booking.startsAt.getTime() - refundDeadlineMinutes * 60_000);
  return until > now ? momentText(lang, until, timezone) : undefined;
}

/**
 * Code's text for each booking a turn's tools held, confirmed, moved or cancelled, in order,
 * read from the booking as it is now. A hold that is no longer held (a newer hold replaced it)
 * says nothing.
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
    const { timezone } = await getSkillSettings(tx, booking.botId);
    const moved = notice.kind === 'moved';
    const advance = booking.advancePaise > 0 ? formatRupees(booking.advancePaise) : undefined;
    if (notice.kind === 'held') {
      if (booking.status === 'held') {
        out.push(texts.bookingHeld(lang, facts, rules.holdMinutes, advance ? { advance } : {}));
      }
    } else if (notice.kind === 'cancel_warning') {
      // Still theirs: nothing was cancelled until they answer this.
      const until = new Date(booking.startsAt.getTime() - rules.refundDeadlineMinutes * 60_000);
      if (advance && booking.status !== 'cancelled') {
        out.push(
          texts.bookingCancelKeepsAdvance(lang, facts, {
            advance,
            refundUntil: momentText(lang, until, timezone),
          }),
        );
      }
    } else if (notice.kind === 'cancelled') {
      if (booking.status === 'cancelled') {
        const refunding = ['refund_pending', 'refunded'].includes(booking.paymentStatus);
        out.push(
          texts.bookingCancelledByCustomer(lang, facts, {
            ...(advance && refunding ? { refund: advance } : {}),
            ...(advance && booking.paymentStatus === 'kept' ? { kept: advance } : {}),
          }),
        );
      }
    } else if (booking.status === 'confirmed') {
      const deadline = new Date(booking.startsAt.getTime() - rules.cancelDeadlineMinutes * 60_000);
      out.push(
        texts.bookingConfirmed(lang, facts, {
          moved,
          ...(deadline > now ? { changeUntil: momentText(lang, deadline, timezone) } : {}),
        }),
      );
    } else if (booking.status === 'pending_approval') {
      out.push(texts.bookingPending(lang, facts, { moved }));
    } else if (booking.status === 'pending_payment') {
      out.push(texts.bookingPaymentLink(lang, facts, paymentAsk(lang, booking, timezone)));
    }
  }
  return out.reverse();
}

/** The chat a booking was made in, and whether a message may go to it now. */
async function chatOf(tx: TenantTx, conversationId: string): Promise<BookingChat | undefined> {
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

interface BookingChat {
  conversationId: string;
  channelId: string;
  lastInboundAt: Date | null;
  channelType: string;
  channelStatus: string;
  blockedAt: Date | null;
  optedOutAt: Date | null;
  languageCode: string | null;
  account: { status: string; closesAt: Date | null };
}

/**
 * How a message about a booking can reach its customer now (§8, §15):
 *
 * - text: their chat takes a normal message (on WhatsApp, within 24 hours of their last one).
 *   On WhatsApp the account's template for this comes along, in case those 24 hours have run
 *   out by the time it goes (the send queue decides).
 * - template: WhatsApp, after the 24 hours, and the account set a template for this.
 * - no_template: the same, without one (or with nothing to fill one with): WhatsApp takes nothing
 *   else.
 * - not_allowed: they blocked the bot or turned automated messages off (/stop), the channel is
 *   off, or the account is paused: no message at all.
 * - no_chat: the booking has no chat (taken by phone, or the chat was deleted).
 *
 * `purpose` null: the message has no template to fall back on.
 */
export type Reach =
  | { status: 'text'; chat: BookingChat; template?: TemplateSetting }
  | { status: 'template'; chat: BookingChat; template: TemplateSetting }
  | { status: 'no_template' | 'not_allowed' | 'no_chat' };

export async function reachOf(
  tx: TenantTx,
  booking: Pick<Booking, 'conversationId'>,
  purpose: TemplatePurpose | null,
  now: Date = new Date(),
): Promise<Reach> {
  const chat = booking.conversationId ? await chatOf(tx, booking.conversationId) : undefined;
  if (!chat) return { status: 'no_chat' };
  if (chat.optedOutAt !== null) return { status: 'not_allowed' };
  const rule = replyRule({
    channelType: chat.channelType,
    channelStatus: chat.channelStatus,
    blockedAt: chat.blockedAt,
    lastInboundAt: chat.lastInboundAt,
    account: chat.account,
    now,
  });
  const template =
    chat.channelType === 'whatsapp' && purpose ? await templateFor(tx, purpose) : undefined;
  if (rule.allowed) return { status: 'text', chat, ...(template ? { template } : {}) };
  // The window is the last thing replyRule checks: everything else allows a message.
  if (rule.code !== 'window_closed') return { status: 'not_allowed' };
  return template ? { status: 'template', chat, template } : { status: 'no_template' };
}

/** The template filled in for this booking, in the language it was approved in. */
export async function filledTemplate(
  tx: TenantTx,
  booking: Booking,
  setting: TemplateSetting,
  fill: (
    lang: texts.Lang,
    facts: texts.BookingFacts,
  ) => { parameters: string[]; text: string } | Promise<{ parameters: string[]; text: string }>,
): Promise<MessageTemplate> {
  const lang = texts.languageOf(setting.language);
  const { parameters, text } = await fill(lang, await bookingFacts(tx, booking, lang));
  return templateMessage(setting, parameters, text);
}

/** Queues a message about a booking in its chat, as the business; the chat moves up the list. */
export async function queueBookingMessage(
  tx: TenantTx,
  booking: Booking,
  chat: BookingChat,
  message: { text: string; template?: MessageTemplate },
): Promise<string> {
  // In the conversation, as the business: the AI reads it as part of the chat later.
  const messageId = await queueReply(tx, {
    tenantId: booking.tenantId,
    conversationId: chat.conversationId,
    channelId: chat.channelId,
    text: message.text,
    purpose: 'conversation',
    author: 'system',
    ...(message.template ? { template: message.template } : {}),
  });
  await tx
    .update(conversations)
    .set({ lastMessageAt: new Date() })
    .where(eq(conversations.id, chat.conversationId));
  return messageId;
}

type TextOf = (
  lang: texts.Lang,
  facts: texts.BookingFacts,
  timezone: string,
) => string | Promise<string>;
type UpdateOf = (lang: texts.Lang, timezone: string) => texts.BookingUpdate;

/**
 * A message in the booking's own chat, if the app allows one now and they haven't turned
 * automated messages off: `textOf`'s words; on WhatsApp after the 24 hours, the account's
 * booking_update template saying `updateOf` (and the same template comes along with a normal
 * message, for the send queue, in case those hours run out before it goes). Whether it could go,
 * and the queued message, which the caller hands to the send queue once the transaction commits.
 */
async function messageChat(
  tx: TenantTx,
  booking: Booking,
  textOf: TextOf,
  updateOf: UpdateOf,
): Promise<{ allowed: boolean; messageId?: string }> {
  const reach = await reachOf(tx, booking, 'booking_update');
  if (reach.status !== 'text' && reach.status !== 'template') return { allowed: false };
  const { timezone } = await getSkillSettings(tx, booking.botId);
  const template = reach.template
    ? await filledTemplate(tx, booking, reach.template, (lang, facts) => {
        const update = updateOf(lang, timezone);
        return {
          parameters: texts.bookingUpdateParameters(lang, facts, update),
          text: texts.bookingUpdate(lang, facts, update),
        };
      })
    : undefined;
  let text = template?.text ?? '';
  if (reach.status === 'text') {
    const lang = texts.languageOf(reach.chat.languageCode);
    text = await textOf(lang, await bookingFacts(tx, booking, lang), timezone);
  }
  const messageId = await queueBookingMessage(tx, booking, reach.chat, {
    text,
    ...(template ? { template } : {}),
  });
  return { allowed: true, messageId };
}

/**
 * Tells the customer, in their own chat, what the team (or the clock) did to their booking — if
 * the app allows a message now (on WhatsApp after 24 hours, through the account's booking_update
 * template), and they haven't turned automated messages off. Records whether they were told;
 * returns the queued message, which the caller hands to the send queue once the transaction
 * commits.
 */
export async function tellCustomer(
  tx: TenantTx,
  booking: Booking,
  notice: CustomerNotice,
): Promise<{ booking: Booking; messageId?: string }> {
  const refundOf = () =>
    notice.kind !== 'approved' && notice.refundPaise
      ? { refund: formatRupees(notice.refundPaise) }
      : {};
  const told = await messageChat(
    tx,
    booking,
    (lang, facts, timezone) => {
      if (notice.kind === 'approved') {
        // With an advance, approving sends the payment link (§12).
        return booking.status === 'pending_payment'
          ? texts.bookingApprovedPay(lang, facts, paymentAsk(lang, booking, timezone))
          : texts.bookingApproved(lang, facts);
      }
      return notice.kind === 'declined'
        ? texts.bookingDeclined(lang, facts, refundOf())
        : texts.bookingCancelledByBusiness(lang, facts, notice.reason, refundOf());
    },
    (lang, timezone): texts.BookingUpdate => {
      if (notice.kind === 'approved') {
        return booking.status === 'pending_payment'
          ? { kind: 'approved_pay', ...paymentAsk(lang, booking, timezone) }
          : { kind: 'approved' };
      }
      return notice.kind === 'declined'
        ? { kind: 'declined', ...refundOf() }
        : { kind: 'cancelled', ...(notice.reason ? { reason: notice.reason } : {}), ...refundOf() };
    },
  );
  const [updated] = await tx
    .update(bookings)
    .set({ customerNotified: told.allowed })
    .where(eq(bookings.id, booking.id))
    .returning();
  return { booking: updated!, ...(told.messageId ? { messageId: told.messageId } : {}) };
}

/**
 * Tells the customer what happened to their advance (§12): paid and booked, ran out, or coming
 * back — on WhatsApp after 24 hours through the booking_update template, like the team's notices
 * (a customer approved a day later pays without writing in the chat). Returns the queued message,
 * if one could go.
 */
export async function tellAboutPayment(
  tx: TenantTx,
  booking: Booking,
  notice: PaymentNotice,
  now: Date = new Date(),
): Promise<string | undefined> {
  const told = await messageChat(
    tx,
    booking,
    async (lang, facts, timezone) => {
      switch (notice.kind) {
        case 'paid': {
          const rules = await bookingRules(tx, booking.botId);
          const deadline = new Date(
            booking.startsAt.getTime() - rules.cancelDeadlineMinutes * 60_000,
          );
          const refundBy = refundUntil(lang, booking, rules.refundDeadlineMinutes, timezone, now);
          return texts.bookingPaid(lang, facts, {
            amount: formatRupees(notice.amountPaise),
            ...(deadline > now ? { changeUntil: momentText(lang, deadline, timezone) } : {}),
            ...(refundBy ? { refundUntil: refundBy } : {}),
          });
        }
        case 'payment_expired':
          return texts.bookingPaymentExpired(lang, facts);
        case 'refunded_slot_taken': {
          const freeTimes = notice.freeSlots
            .map((slot) => whenText(lang, slot.startsAt, slot.endsAt, timezone))
            .join(' · ');
          return texts.bookingRefundedSlotTaken(lang, facts, {
            amount: formatRupees(notice.amountPaise),
            ...(freeTimes ? { freeTimes } : {}),
          });
        }
        case 'refunded_double':
          return texts.bookingRefundedDouble(lang, facts, formatRupees(notice.amountPaise));
        case 'refunded_cancelled':
          return texts.bookingRefundedCancelled(lang, facts, formatRupees(notice.amountPaise));
      }
    },
    (): texts.BookingUpdate => {
      switch (notice.kind) {
        case 'paid':
          return { kind: 'paid', amount: formatRupees(notice.amountPaise) };
        case 'payment_expired':
          return { kind: 'payment_expired' };
        case 'refunded_slot_taken':
          return { kind: 'refunded', why: 'slot_taken', amount: formatRupees(notice.amountPaise) };
        case 'refunded_double':
          return { kind: 'refunded', why: 'double', amount: formatRupees(notice.amountPaise) };
        case 'refunded_cancelled':
          return { kind: 'refunded', why: 'cancelled', amount: formatRupees(notice.amountPaise) };
      }
    },
  );
  return told.messageId;
}
