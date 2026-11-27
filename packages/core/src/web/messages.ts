import { web } from '@replyo/channels';
import { schema, withTenant, type Db } from '@replyo/db';
import { and, desc, eq, gte, inArray, or, sql } from 'drizzle-orm';
import { stripNul } from '../inbound/sanitize.js';
import type { RecordResult } from '../telegram/record.js';

const { messageFeedback, messages, webhookEvents } = schema;

/**
 * Web messages in and out (ARCHITECTURE §18.10).
 *
 * In: a visitor's message is saved to the raw inbox like a webhook, then queued; the worker
 * processes it with the same code as Telegram's and WhatsApp's (contract 2 in docs/TRACKS.md).
 * The API never writes `messages` itself and never calls the AI.
 *
 * Out: the kit sees messages as plain text, never HTML (T-35), with only the payload fields
 * listed in WEB_PAYLOAD_FIELDS (contract 3: the kit ignores fields it doesn't know).
 */

/** The client's own ID for a message (letters, digits, - and _; 8 to 64 of them). */
export const CLIENT_MESSAGE_ID = web.CLIENT_MESSAGE_ID;
/** The longest message a visitor may send. */
export const WEB_MAX_TEXT = web.WEB_MAX_INBOUND_TEXT;

/** Payload fields that reach browsers. `sources`: what an answer was based on. */
export const WEB_PAYLOAD_FIELDS = ['sources', 'rateable', 'rating'] as const;

export interface WebSource {
  title: string;
  url?: string;
  page?: number;
}

/** A message as the kit and the API see it. */
export interface WebMessage {
  id: string;
  /** visitor: the person chatting · bot: the AI or Replyo · agent: a person from the team. */
  author: 'visitor' | 'bot' | 'agent';
  text: string;
  createdAt: string;
  /** The visitor's own messages carry the ID their client gave them. */
  clientMessageId?: string;
  /**
   * rateable: an AI answer the visitor may rate 👍/👎 (D-112); rating: theirs, if they did.
   */
  payload: { sources?: WebSource[]; rateable?: true; rating?: 'up' | 'down' };
}

/** Outbound messages a visitor sees: delivered, or being delivered right now. */
const VISIBLE_OUTBOUND = ['sending', 'sent', 'delivered', 'read'] as const;

type MessageRow = Pick<
  typeof messages.$inferSelect,
  | 'id'
  | 'direction'
  | 'author'
  | 'purpose'
  | 'text'
  | 'payload'
  | 'providerMessageId'
  | 'status'
  | 'createdAt'
>;

const columns = {
  id: messages.id,
  direction: messages.direction,
  author: messages.author,
  purpose: messages.purpose,
  text: messages.text,
  payload: messages.payload,
  providerMessageId: messages.providerMessageId,
  status: messages.status,
  createdAt: messages.createdAt,
};

function sourcesOf(value: unknown): WebSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources = value.flatMap((item): WebSource[] => {
    if (typeof item !== 'object' || item === null) return [];
    const { title, url, page } = item as Record<string, unknown>;
    if (typeof title !== 'string' || !title.trim()) return [];
    return [
      {
        title: title.slice(0, 200),
        ...(typeof url === 'string' && /^https?:\/\//i.test(url) ? { url } : {}),
        ...(typeof page === 'number' && Number.isInteger(page) ? { page } : {}),
      },
    ];
  });
  return sources.length > 0 ? sources : undefined;
}

/** A stored message → what a browser may see. Undefined: not for the visitor's eyes. */
export function toWebMessage(row: MessageRow): WebMessage | undefined {
  if (row.direction === 'outbound') {
    if (!(VISIBLE_OUTBOUND as readonly string[]).includes(row.status)) return undefined;
    const html = row.payload.parse_mode === 'HTML';
    const sources = sourcesOf(row.payload.sources);
    // Only the AI's own answers can be rated: not notices, not a person's replies.
    const rateable = row.author === 'ai' && row.purpose === 'conversation';
    return {
      id: row.id,
      author: row.author === 'agent' ? 'agent' : 'bot',
      text: html ? web.webTextFromHtml(row.text ?? '') : (row.text ?? ''),
      createdAt: row.createdAt.toISOString(),
      payload: {
        ...(sources ? { sources } : {}),
        ...(rateable ? { rateable: true as const } : {}),
      },
    };
  }
  // The client's ID is the provider message ID's last part: <sender>:<clientMessageId>.
  const clientMessageId = row.providerMessageId?.split(':').at(-1);
  return {
    id: row.id,
    author: 'visitor',
    text: row.text ?? '',
    createdAt: row.createdAt.toISOString(),
    ...(clientMessageId && web.CLIENT_MESSAGE_ID.test(clientMessageId) ? { clientMessageId } : {}),
    payload: {},
  };
}

export interface RecordWebMessageInput {
  tenantId: string;
  channelId: string;
  sender: { externalId: string; displayName?: string | null; languageCode?: string | null };
  clientMessageId: string;
  text: string;
  receivedAt?: Date;
}

/**
 * Save first (D-003): a visitor's message lands in the raw inbox. The same client message ID
 * twice is one event (D-005, EC-R03); the caller queues it when it still needs processing.
 */
export async function recordWebMessage(
  db: Db,
  input: RecordWebMessageInput,
): Promise<RecordResult> {
  const text = (stripNul(input.text) as string).trim();
  if (!web.CLIENT_MESSAGE_ID.test(input.clientMessageId) || !text) return { status: 'malformed' };
  const payload: web.WebInboundPayload = {
    v: 1,
    type: 'message',
    clientMessageId: input.clientMessageId,
    sender: {
      externalId: input.sender.externalId,
      ...(input.sender.displayName ? { displayName: input.sender.displayName.slice(0, 200) } : {}),
      ...(input.sender.languageCode ? { languageCode: input.sender.languageCode } : {}),
    },
    text: text.slice(0, web.WEB_MAX_INBOUND_TEXT),
    sentAt: (input.receivedAt ?? new Date()).toISOString(),
  };
  const dedupKey = web.webDedupKey(input.channelId, input.sender.externalId, input.clientMessageId);
  return withTenant(db, input.tenantId, async (tx) => {
    const [inserted] = await tx
      .insert(webhookEvents)
      .values({ tenantId: input.tenantId, channelId: input.channelId, dedupKey, payload })
      .onConflictDoNothing({ target: webhookEvents.dedupKey })
      .returning({ id: webhookEvents.id });
    if (inserted) return { status: 'saved', eventId: inserted.id, needsProcessing: true };
    const [existing] = await tx
      .select({ id: webhookEvents.id, status: webhookEvents.status })
      .from(webhookEvents)
      .where(eq(webhookEvents.dedupKey, dedupKey));
    if (!existing) throw new Error('dedupe conflict with an event this account cannot see');
    return {
      status: 'duplicate',
      eventId: existing.id,
      needsProcessing: existing.status === 'received',
    };
  });
}

const visible = () =>
  or(eq(messages.direction, 'inbound'), inArray(messages.status, [...VISIBLE_OUTBOUND]));

/** History, newest first, `limit` at a time; `before` is the oldest message the client has. */
export async function webHistory(
  db: Db,
  tenantId: string,
  conversationId: string,
  options: { before?: string; limit?: number } = {},
): Promise<{ messages: WebMessage[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  return withTenant(db, tenantId, async (tx) => {
    let cursor: { createdAt: Date; id: string } | undefined;
    if (options.before) {
      [cursor] = await tx
        .select({ createdAt: messages.createdAt, id: messages.id })
        .from(messages)
        .where(and(eq(messages.id, options.before), eq(messages.conversationId, conversationId)));
      if (!cursor) return { messages: [], hasMore: false };
    }
    const rows = await tx
      .select(columns)
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          visible(),
          cursor
            ? sql`(${messages.createdAt}, ${messages.id}) < (${cursor.createdAt}, ${cursor.id})`
            : undefined,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit).flatMap((row) => toWebMessage(row) ?? []);
    // The visitor's own ratings, so 👍/👎 show as they left them.
    const rated = page.filter((m) => m.payload.rateable).map((m) => m.id);
    if (rated.length > 0) {
      const ratings = await tx
        .select({ messageId: messageFeedback.messageId, rating: messageFeedback.rating })
        .from(messageFeedback)
        .where(inArray(messageFeedback.messageId, rated));
      for (const r of ratings) {
        const message = page.find((m) => m.id === r.messageId);
        if (message) message.payload.rating = r.rating;
      }
    }
    return { messages: page, hasMore: rows.length > limit };
  });
}

/** One message of a conversation, as the visitor may see it (for live events). */
export async function webMessageById(
  db: Db,
  tenantId: string,
  conversationId: string,
  messageId: string,
): Promise<WebMessage | undefined> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select(columns)
      .from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId))),
  );
  return row && toWebMessage(row);
}

/**
 * Several messages of a conversation, as the visitor may see them, in one read (a live stream
 * catching up). Messages of other conversations, and ones not for the visitor's eyes, are left
 * out.
 */
export async function webMessagesById(
  db: Db,
  tenantId: string,
  conversationId: string,
  messageIds: readonly string[],
): Promise<Map<string, WebMessage>> {
  const found = new Map<string, WebMessage>();
  if (messageIds.length === 0) return found;
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select(columns)
      .from(messages)
      .where(
        and(inArray(messages.id, [...messageIds]), eq(messages.conversationId, conversationId)),
      ),
  );
  for (const row of rows) {
    const message = toWebMessage(row);
    if (message) found.set(message.id, message);
  }
  return found;
}

/**
 * For servers waiting on a reply (POST /v1/bots/:bot/messages with `wait`): the message, once
 * the worker has saved it, and the replies it got, once the AI is done with it.
 */
export async function webReplies(
  db: Db,
  tenantId: string,
  conversationId: string,
  sent: { senderId: string; clientMessageId: string },
): Promise<{ message?: WebMessage; done: boolean; replies: WebMessage[] }> {
  const providerMessageId = web.webProviderMessageId(sent.senderId, sent.clientMessageId);
  return withTenant(db, tenantId, async (tx) => {
    const [inbound] = await tx
      .select({ ...columns, aiState: messages.aiState })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.providerMessageId, providerMessageId),
          eq(messages.direction, 'inbound'),
        ),
      );
    if (!inbound) return { done: false, replies: [] };
    const message = toWebMessage(inbound);
    if (inbound.aiState === 'pending') return { message, done: false, replies: [] };
    const rows = await tx
      .select(columns)
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.direction, 'outbound'),
          gte(messages.createdAt, inbound.createdAt),
          inArray(messages.status, ['queued', ...VISIBLE_OUTBOUND]),
        ),
      )
      .orderBy(messages.createdAt, messages.id);
    // A reply still queued is on its way: servers get it at once (it is saved, so it's final).
    const replies = rows.flatMap(
      (row) =>
        toWebMessage({ ...row, status: row.status === 'queued' ? 'sent' : row.status }) ?? [],
    );
    return { message, done: true, replies };
  });
}

/**
 * A visitor's 👍/👎 on one of the AI's answers in their own chat (Phase 6, D-112); null takes
 * it back. False when the message isn't an AI answer in this conversation.
 */
export async function rateWebAnswer(
  db: Db,
  tenantId: string,
  input: { conversationId: string; messageId: string; rating: 'up' | 'down' | null },
): Promise<boolean> {
  return withTenant(db, tenantId, async (tx) => {
    const [answer] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.conversationId, input.conversationId),
          eq(messages.direction, 'outbound'),
          eq(messages.author, 'ai'),
          eq(messages.purpose, 'conversation'),
        ),
      );
    if (!answer) return false;
    if (input.rating === null) {
      await tx.delete(messageFeedback).where(eq(messageFeedback.messageId, answer.id));
      return true;
    }
    await tx
      .insert(messageFeedback)
      .values({ tenantId, messageId: answer.id, rating: input.rating })
      .onConflictDoUpdate({
        target: [messageFeedback.tenantId, messageFeedback.messageId],
        set: { rating: input.rating },
      });
    return true;
  });
}
