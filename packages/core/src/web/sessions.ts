import { randomToken, sha256 } from '@replyo/crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import type pg from 'pg';
import { accountAnswers } from '../accounts/lifecycle.js';
import { WEB_TEST_PREFIX, WEB_USER_PREFIX, WEB_VISITOR_PREFIX } from '../identity.js';
import type { VerifiedWebUser } from './identity-token.js';

const { bots, channels, contacts, conversations, tenants, webSessions } = schema;

/**
 * Web chat sessions (D-063, ARCHITECTURE §18.10). Starting one finds (or creates) the bot's web
 * channel, the person's contact and conversation, and returns a short-lived random token; only
 * its SHA-256 is stored. Who the person is was settled before this is called: an anonymous
 * visitor (`visitor:<random id>`) or a user the owner's server signed for (`user:<id>`,
 * contract 1 in docs/TRACKS.md).
 */

export const SESSION_TOKEN_PATTERN = /^ses_[A-Za-z0-9_-]{43}$/;
/** Visitor IDs are bearer secrets for an anonymous chat: long and random. */
export const VISITOR_ID_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;
export const WEB_SESSION_TTL_MS = 12 * 3_600_000;

export type WebIdentity =
  | { kind: 'visitor'; visitorId: string }
  | { kind: 'user'; user: VerifiedWebUser }
  /** The builder's test chat: a dashboard user trying the bot (WEB_TEST_PREFIX). */
  | { kind: 'test'; userId: string; name?: string | null };

export type WebChatErrorCode =
  'bot_not_found' | 'bot_not_live' | 'web_chat_off' | 'invalid_origin' | 'too_many_keys';

/** A reason the chat can't start; the API maps it to a status code. */
export class WebChatError extends Error {
  constructor(
    readonly code: WebChatErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WebChatError';
  }
}

/** What the kit may know about a bot. */
export interface WebBotInfo {
  name: string;
  handle: string;
  greeting: string | null;
  language: 'auto' | 'en' | 'hi';
  /** A person can take over (the handoff skill). */
  handoff: boolean;
  appearance: Record<string, unknown>;
}

export interface StartedWebSession {
  token: string;
  expiresAt: Date;
  sessionId: string;
  channelId: string;
  contactId: string;
  conversationId: string;
  bot: WebBotInfo;
}

export interface StartWebSessionInput {
  tenantId: string;
  botId: string;
  identity: WebIdentity;
  /** The key that started it; none for Replyo's own pages. */
  apiKeyId?: string;
  /** The browser's Origin, or none for apps and servers: later requests must match it. */
  origin?: string;
  /** The browser's language, a hint for fixed texts until the person writes. */
  languageCode?: string;
  /** Replyo's own link page only serves live bots. */
  requireLive?: boolean;
  ttlMs?: number;
}

type Bot = typeof bots.$inferSelect;

export const webBotInfo = (bot: Bot): WebBotInfo => ({
  name: bot.name,
  handle: bot.handle,
  greeting: bot.greeting,
  language: bot.language,
  handoff: bot.skills.handoff === true,
  appearance: bot.appearance,
});

/**
 * The bot's web channel, created by its first chat (D-060). A paused web channel means the
 * owner switched the web chat off.
 */
export async function ensureWebChannel(
  tx: TenantTx,
  tenantId: string,
  botId: string,
): Promise<{ id: string; status: string }> {
  const find = () =>
    tx
      .select({ id: channels.id, status: channels.status })
      .from(channels)
      .where(
        and(
          eq(channels.botId, botId),
          eq(channels.type, 'web'),
          ne(channels.status, 'disconnected'),
        ),
      );
  const [existing] = await find();
  if (existing) return existing;
  // Two first chats at once: the unique index lets one insert win; the other reads it.
  await tx
    .insert(channels)
    .values({ tenantId, botId, type: 'web', displayName: 'Web chat', connectedAt: new Date() })
    .onConflictDoNothing();
  const [created] = await find();
  if (!created) throw new Error('web channel missing after insert');
  return created;
}

async function upsertContact(
  tx: TenantTx,
  target: { tenantId: string; channelId: string },
  identity: WebIdentity,
  languageCode: string | undefined,
) {
  const keepLanguage = sql`coalesce(excluded.language_code, ${contacts.languageCode})`;
  if (identity.kind === 'test') {
    const [row] = await tx
      .insert(contacts)
      .values({
        ...target,
        externalId: `${WEB_TEST_PREFIX}${identity.userId}`,
        displayName: identity.name ? `${identity.name.slice(0, 180)} (test)` : 'Test chat',
        languageCode,
      })
      .onConflictDoUpdate({
        target: [contacts.tenantId, contacts.channelId, contacts.externalId],
        set: { languageCode: keepLanguage },
      })
      .returning();
    return row!;
  }
  if (identity.kind === 'visitor') {
    const [row] = await tx
      .insert(contacts)
      .values({
        ...target,
        externalId: `${WEB_VISITOR_PREFIX}${identity.visitorId}`,
        languageCode,
      })
      .onConflictDoUpdate({
        target: [contacts.tenantId, contacts.channelId, contacts.externalId],
        set: { languageCode: keepLanguage },
      })
      .returning();
    return row!;
  }
  const { user } = identity;
  const now = new Date();
  const [row] = await tx
    .insert(contacts)
    .values({
      ...target,
      externalId: `${WEB_USER_PREFIX}${user.id}`,
      displayName: user.name,
      languageCode,
      phoneE164: user.phone ?? null,
      phoneVerifiedAt: user.phone ? now : null,
      email: user.email ?? null,
      emailVerifiedAt: user.email ? now : null,
    })
    .onConflictDoUpdate({
      target: [contacts.tenantId, contacts.channelId, contacts.externalId],
      set: {
        displayName: sql`coalesce(excluded.display_name, ${contacts.displayName})`,
        languageCode: keepLanguage,
        // Each signed statement says who the user is now (D-062): a phone or an email it no
        // longer carries is no longer trusted (order tools read only verified details).
        phoneE164: sql`excluded.phone_e164`,
        phoneVerifiedAt: sql`excluded.phone_verified_at`,
        email: sql`excluded.email`,
        emailVerifiedAt: sql`excluded.email_verified_at`,
      },
    })
    .returning();
  return row!;
}

/** The person's contact and conversation on the bot's web channel, created if new. */
export async function openWebConversation(
  tx: TenantTx,
  input: { tenantId: string; botId: string; identity: WebIdentity; languageCode?: string },
) {
  const channel = await ensureWebChannel(tx, input.tenantId, input.botId);
  // The builder's test chat works while the web chat is off: only the team can reach it.
  if (channel.status !== 'active' && input.identity.kind !== 'test') {
    throw new WebChatError('web_chat_off', 'The web chat is switched off for this bot.');
  }
  const contact = await upsertContact(
    tx,
    { tenantId: input.tenantId, channelId: channel.id },
    input.identity,
    input.languageCode,
  );
  const [conversation] = await tx
    .insert(conversations)
    .values({
      tenantId: input.tenantId,
      channelId: channel.id,
      botId: input.botId,
      contactId: contact.id,
      externalChatId: contact.externalId,
    })
    .onConflictDoUpdate({
      target: [conversations.tenantId, conversations.contactId],
      set: { externalChatId: sql`excluded.external_chat_id` },
    })
    .returning({ id: conversations.id });
  return { channelId: channel.id, contact, conversationId: conversation!.id };
}

export async function startWebSession(
  db: Db,
  input: StartWebSessionInput,
): Promise<StartedWebSession> {
  const token = `ses_${randomToken(32)}`;
  const expiresAt = new Date(Date.now() + (input.ttlMs ?? WEB_SESSION_TTL_MS));
  return withTenant(db, input.tenantId, async (tx) => {
    const [bot] = await tx.select().from(bots).where(eq(bots.id, input.botId));
    if (!bot) throw new WebChatError('bot_not_found', 'No such bot.');
    if (input.requireLive && bot.status !== 'live') {
      throw new WebChatError('bot_not_live', 'This bot is not live.');
    }
    // A suspended or closing account's bots look like any paused bot to the public (D-108).
    const [account] = await tx
      .select({ status: tenants.status, closesAt: tenants.closesAt })
      .from(tenants);
    if (input.requireLive && (!account || !accountAnswers(account))) {
      throw new WebChatError('bot_not_live', 'This bot is not live.');
    }
    const opened = await openWebConversation(tx, input);
    // Sessions long expired are of no use to anyone.
    await tx
      .delete(webSessions)
      .where(
        and(
          eq(webSessions.contactId, opened.contact.id),
          lt(webSessions.expiresAt, new Date(Date.now() - 24 * 3_600_000)),
        ),
      );
    const [session] = await tx
      .insert(webSessions)
      .values({
        tenantId: input.tenantId,
        botId: input.botId,
        channelId: opened.channelId,
        contactId: opened.contact.id,
        conversationId: opened.conversationId,
        tokenHash: sha256(token),
        apiKeyId: input.apiKeyId,
        origin: input.origin,
        expiresAt,
      })
      .returning({ id: webSessions.id });
    return {
      token,
      expiresAt,
      sessionId: session!.id,
      channelId: opened.channelId,
      contactId: opened.contact.id,
      conversationId: opened.conversationId,
      bot: webBotInfo(bot),
    };
  });
}

/** A live session, found before the account is known (a narrow database function). */
export interface WebSession {
  tenantId: string;
  sessionId: string;
  botId: string;
  channelId: string;
  contactId: string;
  conversationId: string;
  apiKeyId: string | null;
  origin: string | null;
  expiresAt: Date;
}

export async function resolveWebSession(
  pool: pg.Pool,
  token: string,
): Promise<WebSession | undefined> {
  if (!SESSION_TOKEN_PATTERN.test(token)) return undefined;
  const { rows } = await pool.query<{
    tenant_id: string;
    session_id: string;
    bot_id: string;
    channel_id: string;
    contact_id: string;
    conversation_id: string;
    api_key_id: string | null;
    origin: string | null;
    expires_at: Date;
  }>('SELECT * FROM resolve_web_session($1)', [sha256(token)]);
  const row = rows[0];
  return (
    row && {
      tenantId: row.tenant_id,
      sessionId: row.session_id,
      botId: row.bot_id,
      channelId: row.channel_id,
      contactId: row.contact_id,
      conversationId: row.conversation_id,
      apiKeyId: row.api_key_id,
      origin: row.origin,
      expiresAt: row.expires_at,
    }
  );
}

/** How long a test chat's session lasts; the dashboard asks for a new one when it ends. */
export const TEST_CHAT_TTL_MS = 2 * 3_600_000;

/**
 * The builder's test chat (Phase 4): a session for a dashboard user on the bot's web channel,
 * answered even before the bot is live. The dashboard's own origin is the only one that may
 * use it (D-063), and the kit chats on it like on any other session.
 */
export function startTestChat(
  db: Db,
  input: { tenantId: string; botId: string; userId: string; name?: string | null; origin: string },
): Promise<StartedWebSession> {
  return startWebSession(db, {
    tenantId: input.tenantId,
    botId: input.botId,
    identity: { kind: 'test', userId: input.userId, name: input.name },
    origin: input.origin,
    ttlMs: TEST_CHAT_TTL_MS,
  });
}

/** "Start over": the test chat's contact goes, and with it its conversation and sessions. */
export async function resetTestChat(
  db: Db,
  input: { tenantId: string; botId: string; userId: string },
): Promise<void> {
  await withTenant(db, input.tenantId, async (tx) => {
    const webChannels = tx
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.botId, input.botId), eq(channels.type, 'web')));
    await tx
      .delete(contacts)
      .where(
        and(
          inArray(contacts.channelId, webChannels),
          eq(contacts.externalId, `${WEB_TEST_PREFIX}${input.userId}`),
        ),
      );
  });
}
