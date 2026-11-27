import { telegram, web, whatsapp, type InboundEvent, type InboundMessage } from '@replyo/channels';
import { identityHash, randomToken, type Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { complianceIntent } from '../compliance.js';
import { hasConsent } from '../consent.js';
import { queueReply } from '../outbound/queue.js';
import {
  askToErase,
  confirmErasure,
  confirmErasureByKeyword,
  honourStoredOptOut,
  takeEraseButton,
  type ChatErasureContext,
} from '../privacy/chat.js';
import { botPrivacyUrl } from '../privacy/page.js';
import { startHandoff } from '../skills/handoff.js';
import { recordSharedPhone } from '../skills/share-phone.js';
import { telegramTokenContext } from '../telegram/connect.js';
import * as texts from '../texts.js';

const {
  bots,
  channels,
  contacts,
  conversations,
  messages,
  optOuts,
  pendingActions,
  telegramBots,
  tenants,
  webhookEvents,
  whatsappAccounts,
} = schema;

interface Logger {
  warn(obj: object, msg?: string): void;
  error?(obj: object, msg?: string): void;
}

type ChannelType = 'telegram' | 'whatsapp' | 'web';
/** Everything either app can send us. */
type AnyEvent = InboundEvent | whatsapp.WhatsAppStatusUpdate | whatsapp.WhatsAppAccountErrors;

export interface ProcessEventDependencies {
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  /** IDENTITY_HASH_PEPPER: keyed hashes for the opt-out list (D-018). */
  pepper: string;
  privacyUrl: string;
  logger: Logger;
  /** Web chats: the visitor's message appears in their other open tabs (EC-P06). */
  live?: web.WebLivePublisher;
}

/** An AI turn to schedule after commit (debounced: ARCHITECTURE §4.3). */
export interface AiTurnRequest {
  conversationId: string;
  messageId: string;
}

export interface ProcessEventResult {
  status: 'processed' | 'ignored' | 'already_done' | 'not_found';
  /** Outbound messages to put on the send queue (all `queued`). */
  sends: string[];
  /** Customer messages waiting for the AI. */
  aiTurns: AiTurnRequest[];
}

const BUTTON_DATA = /^v1:(consent|handoff|erase|keep):([A-Za-z0-9_-]{22,43})$/;
const CONSENT_PROMPT_EVERY_MS = 24 * 3_600_000;
const BUTTON_LIFETIME_MS = 24 * 3_600_000;
const DEEP_LINK_PAYLOAD = /^[A-Za-z0-9_-]{1,64}$/;

type Contact = typeof contacts.$inferSelect;
type Conversation = typeof conversations.$inferSelect;

/** Everything one event needs while it is handled inside its transaction. */
interface Context {
  tx: TenantTx;
  tenantId: string;
  channelId: string;
  channelType: ChannelType;
  eventId: string;
  /** The bot this channel belongs to (D-051): its name speaks, its skills decide. */
  business: string;
  botId: string;
  handoff: boolean;
  /** The bot looks up orders (Phase 5): a contact card is about proving who you are. */
  orders: boolean;
  fallbackContact: string | null;
  retentionMonths: number;
  privacyUrl: string;
  sends: string[];
  aiTurns: AiTurnRequest[];
  /** Best-effort Telegram calls made after commit (button acknowledgements, leaving groups). */
  afterCommit: ((api: telegram.TelegramApi) => Promise<void>)[];
  /** Web messages saved by this event, announced to the conversation's live connections. */
  webEchoes: { conversationId: string; messageId: string }[];
}

/**
 * Handles one saved event (ARCHITECTURE §2 step 2): who sent it, which conversation, what it
 * means. Compliance commands and consent are plain code (D-016, D-037); everything is
 * idempotent, so a retried job changes nothing twice (D-005).
 */
export async function processEvent(
  job: { tenantId: string; eventId: string },
  deps: ProcessEventDependencies,
): Promise<ProcessEventResult> {
  const { tenantId, eventId } = job;
  let afterCommit: Context['afterCommit'] = [];
  let webEchoes: Context['webEchoes'] = [];
  let channelId = '';
  let channelType: ChannelType = 'telegram';

  const result = await withTenant(deps.db, tenantId, async (tx): Promise<ProcessEventResult> => {
    const [event] = await tx
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.id, eventId))
      .for('update');
    if (!event) return { status: 'not_found', sends: [], aiTurns: [] };
    channelId = event.channelId;

    if (event.status !== 'received') {
      // A retried job: re-queue whatever this event left waiting (enqueueing is idempotent).
      // One query at a time on the transaction's connection.
      const queued = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.sourceEventId, eventId), eq(messages.status, 'queued')));
      const waiting = await tx
        .select({ messageId: messages.id, conversationId: messages.conversationId })
        .from(messages)
        .where(and(eq(messages.sourceEventId, eventId), eq(messages.aiState, 'pending')));
      return { status: 'already_done', sends: queued.map((m) => m.id), aiTurns: waiting };
    }

    const [tenant] = await tx.select({ settings: tenants.settings }).from(tenants);
    const [channel] = await tx
      .select({
        type: channels.type,
        phoneNumberId: whatsappAccounts.phoneNumberId,
        bot: {
          id: bots.id,
          name: bots.name,
          handle: bots.handle,
          skills: bots.skills,
          fallbackContact: bots.fallbackContact,
        },
      })
      .from(channels)
      .innerJoin(bots, eq(bots.id, channels.botId))
      .leftJoin(whatsappAccounts, eq(whatsappAccounts.channelId, channels.id))
      .where(eq(channels.id, event.channelId));
    if (!channel) return { status: 'not_found', sends: [], aiTurns: [] };
    channelType = channel.type;
    const retention = Number((tenant?.settings as { retentionMonths?: unknown })?.retentionMonths);
    const ctx: Context = {
      tx,
      tenantId,
      channelId: event.channelId,
      channelType: channel.type,
      eventId,
      business: channel.bot.name,
      botId: channel.bot.id,
      handoff: channel.bot.skills.handoff === true,
      orders: channel.bot.skills.orders === true,
      fallbackContact: channel.bot.fallbackContact,
      retentionMonths: Number.isInteger(retention) && retention > 0 ? retention : 12,
      // Each bot's own privacy page (EC-J14).
      privacyUrl: botPrivacyUrl(deps.privacyUrl, channel.bot.handle),
      sends: [],
      aiTurns: [],
      afterCommit: [],
      webEchoes: [],
    };

    let inbound: AnyEvent[];
    if (channel.type === 'telegram') {
      inbound = telegram.parseTelegramUpdate(event.payload);
    } else if (channel.type === 'web') {
      // Saved by the chat API after it checked the session (ARCHITECTURE §18.10): one it can't
      // read is a bug between the two, never a visitor's doing — worth a look.
      inbound = web.parseWebEvent(event.payload);
      for (const item of inbound) {
        if (item.type === 'ignored') {
          deps.logger.warn({ event_id: eventId, reason: item.reason }, 'web event ignored');
        }
      }
    } else {
      // Only this channel's number: a Meta app can send several numbers to one URL (EC-A09).
      inbound = whatsapp.parseWhatsAppWebhook(event.payload).flatMap((item) => {
        if (item.event.type === 'ignored' || item.phoneNumberId === channel.phoneNumberId) {
          return [item.event];
        }
        deps.logger.warn(
          { event_id: eventId },
          'WhatsApp webhook for a number this channel does not own',
        );
        return [];
      });
    }
    let handled = false;
    for (const item of inbound) handled = (await handle(ctx, item, deps)) || handled;

    await tx
      .update(webhookEvents)
      .set({ status: handled ? 'processed' : 'ignored', processedAt: new Date() })
      .where(eq(webhookEvents.id, eventId));
    afterCommit = ctx.afterCommit;
    webEchoes = ctx.webEchoes;
    return { status: handled ? 'processed' : 'ignored', sends: ctx.sends, aiTurns: ctx.aiTurns };
  });

  if (afterCommit.length > 0 && channelType === 'telegram') {
    await runAfterCommit(deps, tenantId, channelId, afterCommit);
  }
  for (const echo of webEchoes) {
    // Best effort: the message is saved, and a client that missed this reloads the history.
    await deps.live
      ?.publish(
        { tenantId, conversationId: echo.conversationId },
        { type: 'message', messageId: echo.messageId },
      )
      .catch((err: unknown) => deps.logger.warn({ err }, 'web live event failed'));
  }
  return result;
}

/** Returns true if the event did something (false = ignored). */
async function handle(ctx: Context, event: AnyEvent, deps: ProcessEventDependencies) {
  switch (event.type) {
    case 'wa_status':
      return handleStatus(ctx, event);
    case 'wa_errors':
      // Problems with the business's WhatsApp account or app: alert material (EC-A15).
      (deps.logger.error ?? deps.logger.warn)(
        { channel_id: ctx.channelId, codes: event.errors.map((e) => e.code) },
        'WhatsApp reported account errors',
      );
      return true;
    case 'message':
      // Private chats with people only: groups (EC-B16) and other bots (EC-N18) are ignored.
      if (event.chat.kind !== 'private' || event.sender.isBot) return false;
      return handleMessage(ctx, event, deps);
    case 'message_edited': {
      if (event.chat.kind !== 'private') return false;
      // Shown as edited; no new reply (EC-N20). An edit before the AI answers is what the AI reads.
      const updated = await ctx.tx
        .update(messages)
        .set({ text: event.text ?? null, editedAt: event.editedAt })
        .where(
          and(
            eq(messages.channelId, ctx.channelId),
            eq(messages.providerMessageId, event.providerMessageId),
          ),
        )
        .returning({ id: messages.id });
      return updated.length > 0;
    }
    case 'button_tap':
      return handleButton(ctx, event, deps);
    case 'membership':
      return handleMembership(ctx, event);
    case 'ignored':
      return false;
  }
}

async function upsertContact(ctx: Context, event: InboundMessage): Promise<Contact> {
  const [contact] = await ctx.tx
    .insert(contacts)
    .values({
      tenantId: ctx.tenantId,
      channelId: ctx.channelId,
      externalId: event.sender.externalId,
      displayName: event.sender.displayName,
      username: event.sender.username,
      languageCode: event.sender.languageCode,
      // On WhatsApp the sender's ID is their phone number, verified by WhatsApp (D-036). Not
      // when Meta sends only a username-based ID (BSUID) instead.
      ...(ctx.channelType === 'whatsapp' && /^\d{6,15}$/.test(event.sender.externalId)
        ? { phoneE164: `+${event.sender.externalId}`, phoneVerifiedAt: new Date() }
        : {}),
    })
    .onConflictDoUpdate({
      target: [contacts.tenantId, contacts.channelId, contacts.externalId],
      set: {
        displayName: sql`excluded.display_name`,
        username: sql`excluded.username`,
        languageCode: sql`coalesce(excluded.language_code, ${contacts.languageCode})`,
        // Writing to us means they haven't blocked the bot.
        blockedAt: null,
      },
    })
    .returning();
  return contact!;
}

async function upsertConversation(
  ctx: Context,
  contact: Contact,
  event: InboundMessage,
): Promise<Conversation> {
  const now = new Date();
  const [conversation] = await ctx.tx
    .insert(conversations)
    .values({
      tenantId: ctx.tenantId,
      channelId: ctx.channelId,
      botId: ctx.botId,
      contactId: contact.id,
      externalChatId: event.chat.externalId,
      lastInboundAt: now,
      lastMessageAt: now,
    })
    .onConflictDoUpdate({
      target: [conversations.tenantId, conversations.contactId],
      // A resolved chat opens again when they write (the inbox's "Done" list).
      set: {
        externalChatId: event.chat.externalId,
        lastInboundAt: now,
        lastMessageAt: now,
        status: 'open',
      },
    })
    .returning();
  return conversation!;
}

async function handleMessage(ctx: Context, event: InboundMessage, deps: ProcessEventDependencies) {
  const contact = await honourStoredOptOut(ctx.tx, await upsertContact(ctx, event), {
    pepper: deps.pepper,
    channelType: ctx.channelType,
  });
  const conversation = await upsertConversation(ctx, contact, event);

  const [stored] = await ctx.tx
    .insert(messages)
    .values({
      tenantId: ctx.tenantId,
      conversationId: conversation.id,
      channelId: ctx.channelId,
      direction: 'inbound',
      author: 'customer',
      purpose: event.command ? 'command' : 'conversation',
      kind: event.kind,
      text: event.text,
      payload: {
        forwarded: event.forwarded,
        ...(event.mediaGroupId ? { media_group_id: event.mediaGroupId } : {}),
        // A photo or file: the app's reference only, fetched when the team opens it (D-105).
        ...(event.media ? { media: event.media } : {}),
        ...(event.threadId !== undefined ? { thread_id: event.threadId } : {}),
      },
      providerMessageId: event.providerMessageId,
      providerTimestamp: event.sentAt,
      providerSeq: event.sequence,
      status: 'received',
      sourceEventId: ctx.eventId,
    })
    .onConflictDoNothing({
      target: [messages.tenantId, messages.channelId, messages.providerMessageId],
    })
    .returning({ id: messages.id });
  if (!stored) return true; // the same message twice: stored once, answered once
  if (ctx.channelType === 'web') {
    ctx.webEchoes.push({ conversationId: conversation.id, messageId: stored.id });
  }

  const lang = texts.languageOf(contact.languageCode);
  const reply = (
    text: string,
    purpose: 'conversation' | 'notice' | 'compliance' | 'command',
    buttons?: telegram.InlineButton[][],
  ) =>
    queueReply(ctx.tx, {
      tenantId: ctx.tenantId,
      conversationId: conversation.id,
      channelId: ctx.channelId,
      text,
      purpose,
      buttons,
      threadId: event.threadId,
      sourceEventId: ctx.eventId,
    }).then((id) => void ctx.sends.push(id));

  const intent = event.command?.name ?? complianceIntent(event.text);
  switch (intent) {
    case 'start': {
      const payload = event.command?.payload;
      if (payload && DEEP_LINK_PAYLOAD.test(payload) && !conversation.source) {
        await ctx.tx
          .update(conversations)
          .set({ source: payload })
          .where(eq(conversations.id, conversation.id));
      }
      const wasOptedOut = contact.optedOutAt !== null;
      if (wasOptedOut) await optIn(ctx, contact, deps);
      if (ctx.channelType !== 'telegram') {
        // The START keyword (WhatsApp, the web): replies are back on (no consent tap there).
        await reply(texts.welcomeBack(lang, ctx.business), 'compliance');
      } else if (hasConsent(contact) && !wasOptedOut) {
        await reply(texts.welcomeBack(lang, ctx.business), 'command');
      } else {
        await sendNotice(ctx, contact, lang, reply);
      }
      return true;
    }
    case 'stop':
      await optOut(ctx, contact, deps);
      // Only Telegram has /start; on WhatsApp and the web, START is a keyword.
      await reply(
        texts.stoppedText(
          lang,
          ctx.business,
          ctx.channelType === 'telegram' ? 'telegram' : 'whatsapp',
        ),
        'compliance',
      );
      return true;
    case 'help':
      await reply(texts.helpText(lang, ctx.business, ctx.handoff), 'command');
      return true;
    case 'human':
      if (!ctx.handoff) {
        // A bot without handoff can't promise a person: it shares the owner's contact (EC-Q03).
        await reply(texts.noHandoffText(lang, ctx.business, ctx.fallbackContact), 'command');
        return true;
      }
      // A person, with a message that knows the business hours (Phase 5, D-086).
      await reply(
        await startHandoff(ctx.tx, {
          tenantId: ctx.tenantId,
          botId: ctx.botId,
          conversationId: conversation.id,
          reason: 'asked',
          lang,
          business: ctx.business,
        }),
        'command',
      );
      return true;
    case 'privacy':
      await reply(texts.privacyText(lang, ctx.business, ctx.privacyUrl), 'command');
      return true;
    case 'delete_my_data':
      // Telegram's /delete_my_data or a WhatsApp keyword: ask first (SECURITY.md §7.3).
      await askToErase(erasureChat(ctx, deps, conversation.id, event.threadId), contact, lang);
      return true;
    case 'delete_confirm':
      if (
        await confirmErasureByKeyword(
          erasureChat(ctx, deps, conversation.id, event.threadId),
          contact,
          lang,
        )
      ) {
        return true;
      }
      break; // nothing was asked: an ordinary message
    default:
      if (event.command) {
        await reply(texts.helpText(lang, ctx.business, ctx.handoff), 'command'); // unknown command
        return true;
      }
  }

  // "Share my phone number" (D-036): only the sender's own contact card counts, and the phone
  // is kept even when a person is handling the chat.
  const sharedPhone =
    ctx.channelType === 'telegram' && event.contact
      ? await recordSharedPhone(ctx.tx, contact, event.contact, deps.pepper)
      : undefined;

  // An ordinary message. Opted out or with a person: saved for the team, no automated reply.
  if (contact.optedOutAt || conversation.mode === 'human') return true;
  if (ctx.channelType === 'whatsapp') {
    // WhatsApp: a notice the first time, no Agree button (PLAN §13, question 7), then answers.
    if (!contact.consentPromptedAt) {
      await ctx.tx
        .update(contacts)
        .set({ consentPromptedAt: new Date() })
        .where(eq(contacts.id, contact.id));
      await reply(
        texts.whatsappNotice(lang, {
          business: ctx.business,
          handoff: ctx.handoff,
          privacyUrl: ctx.privacyUrl,
          retentionMonths: ctx.retentionMonths,
        }),
        'notice',
      );
    }
  } else if (ctx.channelType === 'telegram' && !hasConsent(contact)) {
    // Nothing reaches the AI before "Agree" (D-037); the notice repeats at most daily (EC-N12).
    // (The web shows its notice above the chat's input instead, ARCHITECTURE §18.10.)
    const lastPrompt = contact.consentPromptedAt?.getTime() ?? 0;
    if (Date.now() - lastPrompt > CONSENT_PROMPT_EVERY_MS)
      await sendNotice(ctx, contact, lang, reply);
    return true;
  }
  if (sharedPhone === 'not_own' && ctx.orders) {
    // A forwarded or someone else's card never unlocks orders (EC-N24): ask again, with the button.
    const id = await queueReply(ctx.tx, {
      tenantId: ctx.tenantId,
      conversationId: conversation.id,
      channelId: ctx.channelId,
      text: texts.sharePhoneNotOwn(lang),
      purpose: 'conversation',
      replyKeyboard: { requestPhone: texts.sharePhoneButton(lang) },
      threadId: event.threadId,
      sourceEventId: ctx.eventId,
    });
    ctx.sends.push(id);
    return true;
  }
  // Voice notes, photos and files without text: the AI can't read them yet (D-028). A phone the
  // customer just shared goes to the AI, which carries on with what they had asked.
  if (event.kind !== 'text' && !event.text?.trim() && sharedPhone !== 'verified') {
    // An album is one message per photo (EC-N21): one "please type" for all of them.
    if (!(event.mediaGroupId && (await albumAnswered(ctx, conversation.id, event, stored.id)))) {
      await reply(texts.mediaFallback(lang, ctx.business), 'conversation');
    }
    return true;
  }
  // For the AI. Its job runs after a short pause, so a burst gets one reply (D-007).
  await ctx.tx.update(messages).set({ aiState: 'pending' }).where(eq(messages.id, stored.id));
  ctx.aiTurns.push({ conversationId: conversation.id, messageId: stored.id });
  return true;
}

/**
 * Another item of the same album is already in: it got the "please type" reply, or went to the
 * AI with the album's caption. Albums arrive as separate events for one chat, and saving each
 * locks the conversation's row (upsertConversation) until it commits, so the next item sees it.
 */
async function albumAnswered(
  ctx: Context,
  conversationId: string,
  event: InboundMessage,
  storedId: string,
): Promise<boolean> {
  const [sibling] = await ctx.tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, 'inbound'),
        sql`${messages.payload} ->> 'media_group_id' = ${event.mediaGroupId!}`,
        ne(messages.id, storedId),
      ),
    )
    .limit(1);
  return sibling !== undefined;
}

async function sendNotice(
  ctx: Context,
  contact: Contact,
  lang: texts.Lang,
  reply: (text: string, purpose: 'notice', buttons: telegram.InlineButton[][]) => Promise<void>,
) {
  const expiresAt = new Date(Date.now() + BUTTON_LIFETIME_MS);
  const agree = randomToken(16);
  const person = randomToken(16);
  await ctx.tx.insert(pendingActions).values([
    { tenantId: ctx.tenantId, contactId: contact.id, action: 'consent', nonce: agree, expiresAt },
    // "Talk to a person" only exists for bots with handoff (D-050).
    ...(ctx.handoff
      ? [
          {
            tenantId: ctx.tenantId,
            contactId: contact.id,
            action: 'handoff' as const,
            nonce: person,
            expiresAt,
          },
        ]
      : []),
  ]);
  await ctx.tx
    .update(contacts)
    .set({ consentPromptedAt: new Date() })
    .where(eq(contacts.id, contact.id));
  const labels = texts.noticeButtons(lang);
  await reply(
    texts.consentNotice(lang, {
      business: ctx.business,
      privacyUrl: ctx.privacyUrl,
      retentionMonths: ctx.retentionMonths,
      handoff: ctx.handoff,
    }),
    'notice',
    [
      [{ text: labels.agree, callback_data: `v1:consent:${agree}` }],
      ...(ctx.handoff ? [[{ text: labels.person, callback_data: `v1:handoff:${person}` }]] : []),
    ],
  );
}

async function optOut(ctx: Context, contact: Contact, deps: ProcessEventDependencies) {
  await ctx.tx
    .update(contacts)
    .set({ optedOutAt: new Date(), aiConsentAt: null })
    .where(eq(contacts.id, contact.id));
  await ctx.tx
    .insert(optOuts)
    .values({
      tenantId: ctx.tenantId,
      channelType: ctx.channelType,
      identityHash: identityHash(deps.pepper, ctx.channelType, contact.externalId),
    })
    .onConflictDoNothing({ target: [optOuts.tenantId, optOuts.identityHash] });
}

async function optIn(ctx: Context, contact: Contact, deps: ProcessEventDependencies) {
  await ctx.tx.update(contacts).set({ optedOutAt: null }).where(eq(contacts.id, contact.id));
  await ctx.tx
    .delete(optOuts)
    .where(
      eq(optOuts.identityHash, identityHash(deps.pepper, ctx.channelType, contact.externalId)),
    );
}

async function handleButton(
  ctx: Context,
  event: Extract<InboundEvent, { type: 'button_tap' }>,
  deps: ProcessEventDependencies,
) {
  let toast: string | undefined = texts.BUTTON_EXPIRED;
  const answer = () => {
    const text = toast;
    ctx.afterCommit.push((api) => api.answerCallbackQuery(event.callbackId, text));
  };

  const match = BUTTON_DATA.exec(event.data ?? '');
  if (!match) {
    answer();
    return false;
  }
  const [, action, nonce] = match;
  if (action === 'erase' || action === 'keep') {
    const handled = await handleEraseButton(ctx, event, action, nonce!, deps);
    if (handled) toast = undefined;
    answer();
    return handled;
  }
  // A real, unused, unexpired button that belongs to the customer who tapped it (EC-N34).
  const [pending] = await ctx.tx
    .select({ id: pendingActions.id, contact: contacts })
    .from(pendingActions)
    .innerJoin(contacts, eq(contacts.id, pendingActions.contactId))
    .where(
      and(
        eq(pendingActions.nonce, nonce!),
        eq(pendingActions.action, action as 'consent' | 'handoff'),
        isNull(pendingActions.usedAt),
        gt(pendingActions.expiresAt, new Date()),
        eq(contacts.externalId, event.sender.externalId),
        eq(contacts.channelId, ctx.channelId),
      ),
    )
    .for('update');
  if (!pending) {
    answer();
    return false;
  }
  await ctx.tx
    .update(pendingActions)
    .set({ usedAt: new Date() })
    .where(eq(pendingActions.id, pending.id));

  const contact = pending.contact;
  const lang = texts.languageOf(contact.languageCode);
  const [conversation] = await ctx.tx
    .select()
    .from(conversations)
    .where(eq(conversations.contactId, contact.id));
  if (!conversation) {
    answer();
    return false;
  }
  const reply = (text: string) =>
    queueReply(ctx.tx, {
      tenantId: ctx.tenantId,
      conversationId: conversation.id,
      channelId: ctx.channelId,
      text,
      purpose: 'command',
      sourceEventId: ctx.eventId,
    }).then((id) => void ctx.sends.push(id));

  toast = undefined;
  if (action === 'consent') {
    if (contact.optedOutAt) {
      // Only /start (or START) turns replies back on after an opt-out.
      toast =
        lang === 'hi'
          ? 'जवाब फिर से चालू करने के लिए /start भेजें।'
          : 'Send /start to turn replies back on.';
    } else {
      await ctx.tx
        .update(contacts)
        .set({ aiConsentAt: new Date(), consentNoticeVersion: texts.CONSENT_NOTICE_VERSION })
        .where(eq(contacts.id, contact.id));
      await reply(texts.consentThanks(lang, ctx.business));
    }
  } else if (!ctx.handoff) {
    // A button from before the bot lost its handoff skill.
    await reply(texts.noHandoffText(lang, ctx.business, ctx.fallbackContact));
  } else {
    await reply(
      await startHandoff(ctx.tx, {
        tenantId: ctx.tenantId,
        botId: ctx.botId,
        conversationId: conversation.id,
        reason: 'asked',
        lang,
        business: ctx.business,
      }),
    );
  }
  answer();
  return true;
}

async function handleMembership(
  ctx: Context,
  event: Extract<InboundEvent, { type: 'membership' }>,
) {
  switch (event.change) {
    case 'blocked':
    case 'unblocked': {
      const blocked = event.change === 'blocked';
      const [contact] = await ctx.tx
        .update(contacts)
        .set({ blockedAt: blocked ? new Date() : null })
        .where(
          and(
            eq(contacts.channelId, ctx.channelId),
            eq(contacts.externalId, event.actor.externalId),
          ),
        )
        .returning({ id: contacts.id });
      if (contact && blocked) {
        // Nothing can reach a customer who blocked the bot: cancel what's waiting (EC-N15).
        const [conversation] = await ctx.tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(eq(conversations.contactId, contact.id));
        if (conversation) {
          await ctx.tx
            .update(messages)
            .set({ status: 'cancelled', errorCode: 'blocked' })
            .where(
              and(
                eq(messages.conversationId, conversation.id),
                inArray(messages.status, ['queued', 'sending']),
              ),
            );
        }
      }
      return contact !== undefined;
    }
    case 'added_to_group': {
      // Private chats only: one short note, then leave — never an AI call (EC-N17).
      const [bot] = await ctx.tx
        .select({ username: telegramBots.username })
        .from(telegramBots)
        .where(eq(telegramBots.channelId, ctx.channelId));
      const chatId = event.chat.externalId;
      ctx.afterCommit.push(async (api) => {
        await api
          .sendMessage({
            chatId,
            text: texts.privateChatsOnly(bot?.username ?? 'bot'),
            parseMode: 'HTML',
          })
          .catch(() => undefined);
        await api.leaveChat(chatId);
      });
      return true;
    }
    case 'removed_from_group':
      return false;
  }
}

const STATUS_RANK: Record<string, number> = {
  queued: 0,
  sending: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

/**
 * A WhatsApp receipt for a message we sent (ARCHITECTURE §2 Step 5). Statuses only move
 * forward (§5): a late "delivered" never undoes "read". What Meta charged is kept with the
 * message for cost tracking (D-021, Phase 4).
 */
async function handleStatus(ctx: Context, event: whatsapp.WhatsAppStatusUpdate) {
  const [message] = await ctx.tx
    .select({ id: messages.id, status: messages.status, payload: messages.payload })
    .from(messages)
    .where(
      and(
        eq(messages.channelId, ctx.channelId),
        eq(messages.providerMessageId, event.providerMessageId),
        eq(messages.direction, 'outbound'),
      ),
    )
    .for('update');
  if (!message) return false; // a receipt for a message we don't know
  const payload = event.pricing ? { ...message.payload, pricing: event.pricing } : message.payload;

  if (event.status === 'failed') {
    // Many WhatsApp send errors arrive only this way, after the API accepted the message.
    const code = event.errors?.[0]?.code;
    const decision = code === undefined ? undefined : whatsapp.classifyWhatsAppErrorCode(code);
    const known = decision && 'reason' in decision ? decision.reason : undefined;
    await ctx.tx
      .update(messages)
      .set({
        status: 'failed',
        errorCode: known ?? (code === undefined ? 'wa_failed' : `wa_${code}`),
        payload,
      })
      .where(eq(messages.id, message.id));
    if (decision?.action === 'pause_channel') {
      // The account is the problem (payment, restriction, token): nothing else would go out.
      await ctx.tx.update(channels).set({ status: 'paused' }).where(eq(channels.id, ctx.channelId));
    }
    return true;
  }
  const next = event.status === 'played' ? 'read' : event.status;
  const forward =
    (STATUS_RANK[next] ?? -1) > (STATUS_RANK[message.status] ?? Number.MAX_SAFE_INTEGER);
  if (forward || event.pricing) {
    await ctx.tx
      .update(messages)
      .set({ ...(forward ? { status: next } : {}), payload })
      .where(eq(messages.id, message.id));
  }
  return true;
}

/** Best effort: a failure here never fails the event, which is already committed. */
async function runAfterCommit(
  deps: ProcessEventDependencies,
  tenantId: string,
  channelId: string,
  work: Context['afterCommit'],
) {
  try {
    const [bot] = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({ token: telegramBots.tokenCiphertext, status: channels.status })
        .from(telegramBots)
        .innerJoin(channels, eq(channels.id, telegramBots.channelId))
        .where(eq(telegramBots.channelId, channelId)),
    );
    if (!bot?.token) return;
    const api = telegram.createTelegramClient({
      baseUrl: deps.telegramBaseUrl,
      token: deps.keyring.open(bot.token, telegramTokenContext(channelId)),
      timeoutMs: 5_000,
    });
    for (const step of work)
      await step(api).catch((err: unknown) =>
        deps.logger.warn({ err }, 'telegram follow-up failed'),
      );
  } catch (err) {
    deps.logger.warn({ err }, 'telegram follow-up failed');
  }
}

/** The two-way bridge from an event's context to the erasure chat flow (privacy/chat.ts). */
function erasureChat(
  ctx: Context,
  deps: ProcessEventDependencies,
  conversationId: string,
  threadId?: number,
): ChatErasureContext {
  return {
    tx: ctx.tx,
    tenantId: ctx.tenantId,
    channelType: ctx.channelType,
    business: ctx.business,
    pepper: deps.pepper,
    reply: (text, buttons) =>
      queueReply(ctx.tx, {
        tenantId: ctx.tenantId,
        conversationId,
        channelId: ctx.channelId,
        text,
        // Sent even to someone who opted out: it answers their own request.
        purpose: 'compliance',
        buttons,
        threadId,
        sourceEventId: ctx.eventId,
      }).then((id) => void ctx.sends.push(id)),
  };
}

/** "Delete everything" or "Cancel" under the erasure question (EC-J04, EC-N34). */
async function handleEraseButton(
  ctx: Context,
  event: Extract<InboundEvent, { type: 'button_tap' }>,
  verb: 'erase' | 'keep',
  nonce: string,
  deps: ProcessEventDependencies,
): Promise<boolean> {
  const contact = await takeEraseButton(ctx.tx, {
    nonce,
    channelId: ctx.channelId,
    senderExternalId: event.sender.externalId,
  });
  if (!contact) return false;
  const [conversation] = await ctx.tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.contactId, contact.id));
  if (!conversation) return false;
  const chat = erasureChat(ctx, deps, conversation.id);
  const lang = texts.languageOf(contact.languageCode);
  if (verb === 'keep') await chat.reply(texts.eraseCancelled(lang));
  else await confirmErasure(chat, contact, lang);
  return true;
}
