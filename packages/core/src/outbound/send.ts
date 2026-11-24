import { telegram } from '@replyo/channels';
import type { Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { telegramTokenContext } from '../telegram/connect.js';

const { channels, contacts, conversations, messages, telegramBots } = schema;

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
  pacer?: Pacer;
  logger: { warn(obj: object, msg?: string): void };
}

export interface SendOutcome {
  status: 'sent' | 'cancelled' | 'failed' | 'skipped';
  reason?: string;
}

interface Snapshot {
  chatId: string;
  text: string;
  payload: Record<string, unknown>;
  channelId: string;
  conversationId: string;
  contactId: string;
  token: Buffer;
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
          token: telegramBots.tokenCiphertext,
        })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .innerJoin(contacts, eq(contacts.id, conversations.contactId))
        .innerJoin(channels, eq(channels.id, messages.channelId))
        .leftJoin(telegramBots, eq(telegramBots.channelId, channels.id))
        .where(eq(messages.id, messageId))
        .for('update', { of: messages });
      if (!row) return { outcome: { status: 'skipped', reason: 'not_found' } };
      const { message, conversation, contact, channel, token } = row;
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
      if (channel.status !== 'active' || !token) return stop('failed', 'channel_paused');
      return {
        snapshot: {
          chatId: conversation.externalChatId,
          text: message.text ?? '',
          payload: message.payload,
          channelId: channel.id,
          conversationId: conversation.id,
          contactId: contact.id,
          token,
        },
      };
    },
  );
  if ('outcome' in loaded) return loaded.outcome;
  const s = loaded.snapshot;

  // 2. Pace: ≥ 1 s between messages to one chat; nothing while the bot is in flood control.
  const waitMs =
    (await deps.pacer?.acquire({
      tenantId,
      channelId: s.channelId,
      conversationId: s.conversationId,
    })) ?? 0;
  if (waitMs > 0) throw new SendPacedError(waitMs);

  // 3. Mark sending, then call Telegram.
  await withTenant(db, tenantId, (tx) =>
    tx
      .update(messages)
      .set({ status: 'sending', attempts: sql`${messages.attempts} + 1` })
      .where(and(eq(messages.id, messageId), inArray(messages.status, ['queued', 'sending']))),
  );
  const api = telegram.createTelegramClient({
    baseUrl: deps.telegramBaseUrl,
    token: deps.keyring.open(s.token, telegramTokenContext(s.channelId)),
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
    });

  let sent: telegram.SentMessage | undefined;
  let failure: unknown;
  try {
    sent = await send(s.text, html ? 'HTML' : undefined);
  } catch (err) {
    failure = err;
    const decision = telegram.classifyTelegramError(err);
    if (html && decision.action === 'give_up' && decision.reason === 'bad_formatting') {
      // Our HTML was rejected: resend once as plain text, and flag the bug (EC-N28).
      deps.logger.warn({ message_id: messageId }, 'telegram rejected our HTML; sent as plain text');
      try {
        sent = await send(telegram.stripHtml(s.text));
        failure = undefined;
      } catch (plainErr) {
        failure = plainErr;
      }
    }
  }

  // 4. Record what happened.
  if (sent) {
    await setStatus({
      status: 'sent',
      providerMessageId: `${s.chatId}:${sent.message_id}`,
      sentAt: new Date(sent.date * 1000),
      errorCode: null,
    });
    return { status: 'sent' };
  }

  const decision = telegram.classifyTelegramError(failure);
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
      if (retryAfterMs) {
        // Flood control is per bot: everything from this bot waits (EC-N29).
        await deps.pacer?.pauseChannel({ tenantId, channelId: s.channelId }, retryAfterMs);
      }
      throw new RetryableSendError(decision.action, retryAfterMs);
    }
    case 'give_up': {
      await setStatus({ status: 'failed', errorCode: decision.reason });
      if (['blocked', 'deactivated', 'chat_not_found'].includes(decision.reason)) {
        await withTenant(db, tenantId, (tx) =>
          tx.update(contacts).set({ blockedAt: new Date() }).where(eq(contacts.id, s.contactId)),
        );
      }
      return { status: 'failed', reason: decision.reason };
    }
    case 'pause_channel': {
      // The token was revoked: pause the bot, keep the message visible as failed (EC-N30).
      await withTenant(db, tenantId, (tx) =>
        tx.update(channels).set({ status: 'paused' }).where(eq(channels.id, s.channelId)),
      );
      await setStatus({ status: 'failed', errorCode: 'channel_paused' });
      return { status: 'failed', reason: 'channel_paused' };
    }
  }
}
