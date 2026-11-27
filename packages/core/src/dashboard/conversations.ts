import type { ChannelType } from '@replyo/channels';
import { schema, withTenant, type Db } from '@replyo/db';
import { isUuid } from '@replyo/shared';
import { and, desc, eq, lt, or, sql, type SQL } from 'drizzle-orm';
import { mediaInfo } from '../inbox/media.js';

const { bots, channels, contacts, conversations, messages } = schema;

/**
 * Conversations as the dashboard shows them (ARCHITECTURE §11): every chat of every bot,
 * across channels, newest first, searchable. Pages are cursors, never offsets. Everything a
 * customer wrote is returned as plain text; the browser shows it as text (T-09, EC-G07).
 */

export interface ConversationItem {
  id: string;
  botId: string;
  botName: string;
  channelType: ChannelType;
  mode: 'ai' | 'human';
  status: 'open' | 'resolved';
  lastMessageAt: Date;
  contact: {
    id: string;
    displayName: string | null;
    username: string | null;
    optedOut: boolean;
    blocked: boolean;
  };
  lastMessage: { text: string | null; direction: 'inbound' | 'outbound'; kind: string } | null;
}

interface Cursor {
  at: string;
  id: string;
}
/**
 * The sort key exactly as PostgreSQL keeps it, to the microsecond, in UTC. A JS Date would round
 * it to the millisecond, and chats in between would fall through the gap between two pages.
 */
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(value: string | undefined): Cursor | undefined {
  if (!value) return undefined;
  try {
    const c = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (typeof c.at === 'string' && CURSOR_AT.test(c.at) && isUuid(c.id)) {
      return { at: c.at, id: c.id };
    }
  } catch {
    // A broken cursor is just the first page.
  }
  return undefined;
}

/** LIKE treats % and _ as wildcards; a search for "50%" means the text "50%". */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function listConversations(
  db: Db,
  tenantId: string,
  options: { botId?: string; q?: string; cursor?: string; limit?: number } = {},
): Promise<{ items: ConversationItem[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const sortKey = sql`coalesce(${conversations.lastMessageAt}, ${conversations.createdAt})`;
  const cursor = decodeCursor(options.cursor);
  const q = options.q?.trim().slice(0, 100);
  const filters: (SQL | undefined)[] = [
    options.botId ? eq(conversations.botId, options.botId) : undefined,
    cursor
      ? sql`(${sortKey}, ${conversations.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      : undefined,
    q
      ? or(
          sql`${contacts.displayName} ILIKE ${likePattern(q)}`,
          sql`${contacts.username} ILIKE ${likePattern(q)}`,
          sql`EXISTS (SELECT 1 FROM ${messages} m WHERE m.tenant_id = ${conversations.tenantId}
                AND m.conversation_id = ${conversations.id} AND m.text ILIKE ${likePattern(q)})`,
        )
      : undefined,
  ];

  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        id: conversations.id,
        botId: conversations.botId,
        botName: bots.name,
        channelType: channels.type,
        mode: conversations.mode,
        status: conversations.status,
        sortKey: sql<Date>`${sortKey}`.mapWith((v: string | Date) => new Date(v)),
        cursorAt: sql<string>`to_char(${sortKey} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        contactId: contacts.id,
        displayName: contacts.displayName,
        username: contacts.username,
        optedOutAt: contacts.optedOutAt,
        blockedAt: contacts.blockedAt,
        lastText: sql<string | null>`last.text`,
        lastDirection: sql<'inbound' | 'outbound' | null>`last.direction`,
        lastKind: sql<string | null>`last.kind`,
      })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .innerJoin(bots, eq(bots.id, conversations.botId))
      .leftJoin(
        sql`LATERAL (SELECT m.text, m.direction, m.kind FROM ${messages} m
             WHERE m.tenant_id = ${conversations.tenantId} AND m.conversation_id = ${conversations.id}
             ORDER BY m.created_at DESC, m.id DESC LIMIT 1) last`,
        sql`true`,
      )
      .where(and(...filters))
      .orderBy(desc(sortKey), desc(conversations.id))
      .limit(limit + 1),
  );

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      id: r.id,
      botId: r.botId,
      botName: r.botName,
      channelType: r.channelType,
      mode: r.mode,
      status: r.status,
      lastMessageAt: r.sortKey,
      contact: {
        id: r.contactId,
        displayName: r.displayName,
        username: r.username,
        optedOut: r.optedOutAt !== null,
        blocked: r.blockedAt !== null,
      },
      lastMessage:
        r.lastDirection !== null
          ? { text: r.lastText, direction: r.lastDirection, kind: r.lastKind ?? 'text' }
          : null,
    })),
    nextCursor:
      rows.length > limit && last ? encodeCursor({ at: last.cursorAt, id: last.id }) : null,
  };
}

export interface ConversationDetail {
  id: string;
  botId: string;
  botName: string;
  channelType: ChannelType;
  channelStatus: string;
  mode: 'ai' | 'human';
  status: 'open' | 'resolved';
  createdAt: Date;
  contact: {
    id: string;
    displayName: string | null;
    username: string | null;
    languageCode: string | null;
    phone: string | null;
    phoneVerified: boolean;
    email: string | null;
    optedOutAt: Date | null;
    blockedAt: Date | null;
    aiConsentAt: Date | null;
    firstSeenAt: Date;
  };
}

export async function getConversation(
  db: Db,
  tenantId: string,
  conversationId: string,
): Promise<ConversationDetail | undefined> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        conversation: conversations,
        contact: contacts,
        channel: channels,
        botName: bots.name,
      })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .innerJoin(bots, eq(bots.id, conversations.botId))
      .where(eq(conversations.id, conversationId)),
  );
  if (!row) return undefined;
  const { conversation, contact, channel } = row;
  return {
    id: conversation.id,
    botId: conversation.botId,
    botName: row.botName,
    channelType: channel.type,
    channelStatus: channel.status,
    mode: conversation.mode,
    status: conversation.status,
    createdAt: conversation.createdAt,
    contact: {
      id: contact.id,
      displayName: contact.displayName,
      username: contact.username,
      languageCode: contact.languageCode,
      phone: contact.phoneE164,
      phoneVerified: contact.phoneVerifiedAt !== null,
      email: contact.email,
      optedOutAt: contact.optedOutAt,
      blockedAt: contact.blockedAt,
      aiConsentAt: contact.aiConsentAt,
      firstSeenAt: contact.createdAt,
    },
  };
}

export interface MessageView {
  id: string;
  direction: 'inbound' | 'outbound';
  author: 'customer' | 'ai' | 'agent' | 'system';
  purpose: 'conversation' | 'notice' | 'compliance' | 'command';
  kind: string;
  text: string | null;
  status: string;
  errorCode: string | null;
  /** Only what the dashboard shows: never button data (it holds single-use nonces). */
  sources: { title: string; url?: string; page?: number }[];
  forwarded: boolean;
  /** Who from the team wrote it (the inbox). */
  agentName: string | null;
  /** A photo or file they sent: what to show, never the app's reference (D-105). */
  media: ReturnType<typeof mediaInfo>;
  editedAt: Date | null;
  createdAt: Date;
}

const sourcesOf = (payload: Record<string, unknown>): MessageView['sources'] =>
  Array.isArray(payload.sources)
    ? payload.sources.flatMap((s: unknown) => {
        const item = s as { title?: unknown; url?: unknown; page?: unknown };
        if (typeof item.title !== 'string') return [];
        return [
          {
            title: item.title,
            ...(typeof item.url === 'string' ? { url: item.url } : {}),
            ...(typeof item.page === 'number' ? { page: item.page } : {}),
          },
        ];
      })
    : [];

/** Newest first; `before` is the oldest message ID of the previous page (UUIDv7: time order). */
export async function listMessages(
  db: Db,
  tenantId: string,
  conversationId: string,
  options: { before?: string; limit?: number } = {},
): Promise<{ items: MessageView[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const before = isUuid(options.before) ? options.before : undefined;
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          before ? lt(messages.id, before) : undefined,
        ),
      )
      .orderBy(desc(messages.id))
      .limit(limit + 1),
  );
  const page = rows.slice(0, limit);
  return {
    items: page.map((m) => ({
      id: m.id,
      direction: m.direction,
      author: m.author,
      purpose: m.purpose,
      kind: m.kind,
      text: m.text,
      status: m.status,
      errorCode: m.errorCode,
      sources: sourcesOf(m.payload),
      forwarded: m.payload.forwarded === true,
      media: mediaInfo(m.payload),
      agentName:
        typeof (m.payload.agent as { name?: unknown } | undefined)?.name === 'string'
          ? (m.payload.agent as { name: string }).name
          : null,
      editedAt: m.editedAt,
      createdAt: m.createdAt,
    })),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}
