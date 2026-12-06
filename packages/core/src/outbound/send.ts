import { telegram, web, whatsapp, type SendErrorClass } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, exists, inArray, ne, or, sql } from 'drizzle-orm';
import { isTestContact } from '../identity.js';
import { telegramTokenContext } from '../telegram/connect.js';
import { whatsAppTokenContext } from '../whatsapp/connect.js';
import { htmlToWhatsApp } from '../whatsapp/render.js';
import { templateOf, type MessageTemplate } from './queue.js';

const { channels, contacts, conversations, messages, telegramBots, whatsappAccounts } = schema;

/** WhatsApp only allows free-form replies within 24 h of the customer's last message. */
const WHATSAPP_WINDOW_MS = 24 * 3_600_000;

/** Makes the queue retry later; carries Telegram's retry_after when there is one (§4.5). */
export class RetryableSendError extends Error {
  constructor(
    readonly reason: string,
    readonly retryAfterMs?: number,
  ) {
    super(`send will be retried: ${reason}`);
    this.name = 'RetryableSendError';
  }
}

/** Nothing is left to send once the reply is rendered for the app: a retry can't change that. */
class NothingToSendError extends Error {
  constructor() {
    super('the reply is empty once rendered');
    this.name = 'NothingToSendError';
  }
}

/** The chat or bot must wait; the job is delayed without using up a retry. */
export class SendPacedError extends Error {
  constructor(readonly waitMs: number) {
    super(`paced for ${waitMs} ms`);
    this.name = 'SendPacedError';
  }
}

/** Rate limits (ARCHITECTURE §4.6). Keys are IDs only: nothing personal in Redis. */
export interface Pacer {
  /** Milliseconds until this conversation may get another message; 0 reserves the slot now. */
  acquire(key: { tenantId: string; channelId: string; conversationId: string }): Promise<number>;
  /** After flood control (429): hold every send of this bot for `ms`. */
  pauseChannel(key: { tenantId: string; channelId: string }, ms: number): Promise<void>;
}

export interface SendDependencies {
  db: Db;
  keyring: Keyring;
  telegramBaseUrl: string;
  /** WhatsApp Cloud API: Meta's Graph API, or the fake one locally. */
  whatsapp?: { graphBaseUrl: string; apiVersion: string };
  pacer?: Pacer;
  /** Web chats: delivering a reply is publishing it to the conversation's live connections. */
  live?: web.WebLivePublisher;
  logger: { warn(obj: object, msg?: string): void };
}

export interface SendOutcome {
  status: 'sent' | 'cancelled' | 'failed' | 'skipped';
  reason?: string;
}

interface Snapshot {
  channelType: 'telegram' | 'whatsapp' | 'web';
  chatId: string;
  text: string;
  payload: Record<string, unknown>;
  channelId: string;
  conversationId: string;
  contactId: string;
  /** The app's token (Telegram, WhatsApp); the web needs none. */
  token: Buffer | null;
  phoneNumberId?: string;
  /** WhatsApp after the 24 hours: the message's template goes instead of its text. */
  template?: MessageTemplate;
}

/** What the app said when it accepted our message. */
interface Accepted {
  providerMessageId: string;
  sentAt: Date;
}

/**
 * Delivers one outbound message (ARCHITECTURE §4.4). At-least-once (D-006): if the worker
 * dies after Telegram accepted the message but before we recorded it, the job runs again and
 * the customer may get it twice — never zero times.
 */
export async function sendOutboundMessage(
  job: { tenantId: string; messageId: string; isLastAttempt: boolean },
  deps: SendDependencies,
): Promise<SendOutcome> {
  const { tenantId, messageId } = job;
  const { db } = deps;

  const setStatus = (fields: Partial<typeof messages.$inferInsert>) =>
    withTenant(db, tenantId, (tx) =>
      tx.update(messages).set(fields).where(eq(messages.id, messageId)),
    );

  // 1. Load, and run the final checks under a row lock.
  const loaded = await withTenant(
    db,
    tenantId,
    async (tx): Promise<{ outcome: SendOutcome } | { snapshot: Snapshot }> => {
      const [row] = await tx
        .select({
          message: messages,
          conversation: conversations,
          contact: contacts,
          channel: channels,
          telegramToken: telegramBots.tokenCiphertext,
          whatsappToken: whatsappAccounts.tokenCiphertext,
          phoneNumberId: whatsappAccounts.phoneNumberId,
        })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .innerJoin(contacts, eq(contacts.id, conversations.contactId))
        .innerJoin(channels, eq(channels.id, messages.channelId))
        .leftJoin(telegramBots, eq(telegramBots.channelId, channels.id))
        .leftJoin(whatsappAccounts, eq(whatsappAccounts.channelId, channels.id))
        .where(eq(messages.id, messageId))
        .for('update', { of: messages });
      if (!row) return { outcome: { status: 'skipped', reason: 'not_found' } };
      const { message, conversation, contact, channel } = row;
      const token = channel.type === 'telegram' ? row.telegramToken : row.whatsappToken;
      if (message.direction !== 'outbound' || !['queued', 'sending'].includes(message.status)) {
        return { outcome: { status: 'skipped', reason: message.status } }; // already handled
      }
      const stop = async (status: 'cancelled' | 'failed', reason: string) => {
        await tx
          .update(messages)
          .set({ status, errorCode: reason })
          .where(eq(messages.id, messageId));
        return { outcome: { status, reason } };
      };
      if (contact.blockedAt) return stop('cancelled', 'blocked');
      // Opt-out confirmations still go out; agents may answer a customer who wrote to them.
      if (contact.optedOutAt && message.purpose !== 'compliance' && message.author !== 'agent') {
        return stop('cancelled', 'opted_out');
      }
      // A human took over while the AI was writing: the AI message never goes out (D-017).
      if (message.author === 'ai' && conversation.mode === 'human') {
        return stop('cancelled', 'human_took_over');
      }
      if (channel.status === 'disconnected') return stop('cancelled', 'channel_disconnected');
      // The builder's test chat works while the web chat is off (Phase 4).
      const testChat = channel.type === 'web' && isTestContact(contact.externalId);
      if ((channel.status !== 'active' && !testChat) || (!token && channel.type !== 'web')) {
        return stop('failed', 'channel_paused');
      }
      // WhatsApp: free-form replies only within 24 h of the customer's last message (§18.2);
      // after that only an approved template — one a booking's message carries (BOOKINGS §15).
      let template: MessageTemplate | undefined;
      if (
        channel.type === 'whatsapp' &&
        (!conversation.lastInboundAt ||
          Date.now() - conversation.lastInboundAt.getTime() > WHATSAPP_WINDOW_MS)
      ) {
        template = templateOf(message.payload);
        if (!template) return stop('cancelled', 'window_closed');
      }
      return {
        snapshot: {
          channelType: channel.type,
          phoneNumberId: row.phoneNumberId ?? undefined,
          chatId: conversation.externalChatId,
          text: message.text ?? '',
          payload: message.payload,
          channelId: channel.id,
          conversationId: conversation.id,
          contactId: contact.id,
          token,
          ...(template ? { template } : {}),
        },
      };
    },
  );
  if ('outcome' in loaded) return loaded.outcome;
  const s = loaded.snapshot;

  // 2. Pace: ≥ 1 s between messages to one chat; nothing while the bot is in flood control.
  // The web has no app in between to flood.
  const waitMs =
    s.channelType === 'web'
      ? 0
      : ((await deps.pacer?.acquire({
          tenantId,
          channelId: s.channelId,
          conversationId: s.conversationId,
        })) ?? 0);
  if (waitMs > 0) throw new SendPacedError(waitMs);

  // 3. Mark sending, then call the app. The checks above ran in another transaction: a person
  // may have taken the chat over since, and then the AI's reply never goes out (D-017).
  const [marked] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(messages)
      .set({ status: 'sending', attempts: sql`${messages.attempts} + 1` })
      .where(
        and(
          eq(messages.id, messageId),
          inArray(messages.status, ['queued', 'sending']),
          or(
            ne(messages.author, 'ai'),
            exists(
              tx
                .select({ id: conversations.id })
                .from(conversations)
                .where(
                  and(eq(conversations.id, messages.conversationId), eq(conversations.mode, 'ai')),
                ),
            ),
          ),
        ),
      )
      .returning({ id: messages.id }),
  );
  if (!marked) return stopUnsent(db, tenantId, messageId);
  let sent: Accepted | undefined;
  let failure: unknown;
  try {
    sent =
      s.channelType === 'telegram'
        ? await sendTelegram(s, deps, messageId)
        : s.channelType === 'whatsapp'
          ? await sendWhatsApp(s, deps)
          : await sendWeb(s, deps, tenantId, messageId);
  } catch (err) {
    failure = err;
  }

  // 4. Record what happened. A template keeps its own words in the chat (what the customer got),
  // and says it went as one.
  if (sent) {
    await setStatus({
      status: 'sent',
      providerMessageId: sent.providerMessageId,
      sentAt: sent.sentAt,
      errorCode: null,
      ...(s.template
        ? { text: s.template.text, payload: { ...s.payload, sent_as: 'template' } }
        : {}),
    });
    return { status: 'sent' };
  }

  const decision: SendErrorClass =
    failure instanceof NothingToSendError
      ? { action: 'give_up', reason: 'empty_message' }
      : s.channelType === 'telegram'
        ? telegram.classifyTelegramError(failure)
        : s.channelType === 'whatsapp'
          ? whatsapp.classifyWhatsAppError(failure)
          : web.classifyWebError(failure);
  switch (decision.action) {
    case 'retry':
    case 'retry_after': {
      if (job.isLastAttempt) {
        await setStatus({ status: 'failed', errorCode: 'retries_exhausted' });
        return { status: 'failed', reason: 'retries_exhausted' };
      }
      // Back to queued, so the reconciler sees it as waiting rather than stuck mid-send.
      await setStatus({ status: 'queued', errorCode: 'retrying' });
      const retryAfterMs = decision.action === 'retry_after' ? decision.seconds * 1000 : undefined;
      // WhatsApp's 131056 is one customer's limit (pair rate): that chat waits, the number doesn't.
      const oneCustomer = failure instanceof whatsapp.WhatsAppApiError && failure.code === 131056;
      if (retryAfterMs && !oneCustomer) {
        // Flood control is per bot or number: everything from it waits (EC-N29, EC-H04).
        await deps.pacer?.pauseChannel({ tenantId, channelId: s.channelId }, retryAfterMs);
      }
      throw new RetryableSendError(decision.action, retryAfterMs);
    }
    case 'give_up': {
      await setStatus({ status: 'failed', errorCode: decision.reason });
      // Telegram says plainly when a customer is unreachable; WhatsApp's errors don't (131026).
      if (
        s.channelType === 'telegram' &&
        ['blocked', 'deactivated', 'chat_not_found'].includes(decision.reason)
      ) {
        await withTenant(db, tenantId, (tx) =>
          tx.update(contacts).set({ blockedAt: new Date() }).where(eq(contacts.id, s.contactId)),
        );
      }
      return { status: 'failed', reason: decision.reason };
    }
    case 'pause_channel': {
      // The token was revoked, or the account is restricted: pause the channel, keep the message
      // visible as failed (EC-N30, EC-H06).
      await withTenant(db, tenantId, (tx) =>
        tx.update(channels).set({ status: 'paused' }).where(eq(channels.id, s.channelId)),
      );
      await setStatus({ status: 'failed', errorCode: 'channel_paused' });
      return { status: 'failed', reason: 'channel_paused' };
    }
  }
}

/**
 * The move to "sending" changed nothing: the message was cancelled or sent meanwhile, or a
 * person took the chat over since the checks — then the AI's reply is cancelled here.
 */
async function stopUnsent(db: Db, tenantId: string, messageId: string): Promise<SendOutcome> {
  const [cancelled] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(messages)
      .set({ status: 'cancelled', errorCode: 'human_took_over' })
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.author, 'ai'),
          inArray(messages.status, ['queued', 'sending']),
        ),
      )
      .returning({ id: messages.id }),
  );
  return cancelled
    ? { status: 'cancelled', reason: 'human_took_over' }
    : { status: 'skipped', reason: 'changed' };
}

/** The stored keyboard, if it's one we made (Phase 5, D-036). */
function replyKeyboardOf(value: unknown): telegram.ReplyKeyboard | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const keyboard = value as { requestPhone?: unknown; remove?: unknown };
  if (keyboard.remove === true) return { remove: true };
  if (typeof keyboard.requestPhone === 'string') return { requestPhone: keyboard.requestPhone };
  return undefined;
}

/** Telegram: HTML, with one plain-text retry if Telegram rejects our markup (EC-N28). */
async function sendTelegram(
  s: Snapshot,
  deps: SendDependencies,
  messageId: string,
): Promise<Accepted> {
  const api = telegram.createTelegramClient({
    baseUrl: deps.telegramBaseUrl,
    token: deps.keyring.open(s.token!, telegramTokenContext(s.channelId)),
  });
  const html = s.payload.parse_mode === 'HTML';
  const send = (text: string, parseMode?: 'HTML') =>
    api.sendMessage({
      chatId: s.chatId,
      text,
      parseMode,
      threadId: typeof s.payload.thread_id === 'number' ? s.payload.thread_id : undefined,
      buttons: Array.isArray(s.payload.buttons)
        ? (s.payload.buttons as telegram.InlineButton[][])
        : undefined,
      replyKeyboard: replyKeyboardOf(s.payload.reply_keyboard),
    });
  let sent: telegram.SentMessage;
  try {
    sent = await send(s.text, html ? 'HTML' : undefined);
  } catch (err) {
    const decision = telegram.classifyTelegramError(err);
    if (!(html && decision.action === 'give_up' && decision.reason === 'bad_formatting')) throw err;
    deps.logger.warn({ message_id: messageId }, 'telegram rejected our HTML; sent as plain text');
    sent = await send(telegram.stripHtml(s.text));
  }
  return {
    providerMessageId: `${s.chatId}:${sent.message_id}`,
    sentAt: new Date(sent.date * 1000),
  };
}

/**
 * WhatsApp: our stored HTML becomes WhatsApp markup (*bold*, _italic_), split into at most two
 * messages (each one is billed). Status webhooks then move it to delivered and read (§2 Step 5).
 */
async function sendWhatsApp(s: Snapshot, deps: SendDependencies): Promise<Accepted> {
  if (!deps.whatsapp || !s.phoneNumberId) throw new Error('WhatsApp sending is not configured');
  const api = whatsapp.createWhatsAppClient({
    baseUrl: deps.whatsapp.graphBaseUrl,
    apiVersion: deps.whatsapp.apiVersion,
    phoneNumberId: s.phoneNumberId,
    accessToken: deps.keyring.open(s.token!, whatsAppTokenContext(s.channelId)),
  });
  // One message, billed as a template; its words are Meta's, its blanks ours.
  if (s.template) {
    const { wamid } = await api.sendTemplate({
      to: s.chatId,
      name: s.template.name,
      language: s.template.language,
      bodyParameters: s.template.parameters,
    });
    return { providerMessageId: wamid, sentAt: new Date() };
  }
  const text = s.payload.parse_mode === 'HTML' ? htmlToWhatsApp(s.text) : s.text;
  const parts = whatsapp
    .splitWhatsAppText(text)
    .slice(0, whatsapp.WHATSAPP_LIMITS.maxMessagesPerReply);
  // An empty reply never counts as sent: it failed, visibly.
  if (parts.length === 0) throw new NothingToSendError();
  let first: string | undefined;
  for (const part of parts) {
    const { wamid } = await api.sendText({ to: s.chatId, text: part });
    first ??= wamid;
  }
  // Receipts for the first part move the message along; a second part is rare.
  return { providerMessageId: first!, sentAt: new Date() };
}

/**
 * The web (ARCHITECTURE §18.10): the reply is already saved, so delivering it means telling the
 * conversation's open connections (live events, IDs only). Without a live-event store the reply
 * is still delivered: clients read it from the history.
 */
async function sendWeb(
  s: Snapshot,
  deps: SendDependencies,
  tenantId: string,
  messageId: string,
): Promise<Accepted> {
  if (!deps.live) return { providerMessageId: `history:${messageId}`, sentAt: new Date() };
  const eventId = await deps.live.publish(
    { tenantId, conversationId: s.conversationId },
    { type: 'message', messageId },
  );
  // Where in the conversation's live stream it went out (unique per conversation).
  return { providerMessageId: `${s.conversationId}:${eventId}`, sentAt: new Date() };
}
