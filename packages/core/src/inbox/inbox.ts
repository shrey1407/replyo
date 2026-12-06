import { telegram, type ChannelType } from '@replyo/channels';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { accountAnswers } from '../accounts/lifecycle.js';
import { queueReply } from '../outbound/queue.js';
import { draftEdit } from './draft-edits.js';

const {
  authUsers,
  bots,
  channels,
  contacts,
  conversationNotes,
  conversations,
  handoffs,
  memberships,
  messages,
  tenants,
} = schema;

/**
 * The team inbox (Phase 5's screens on Phase 4's dashboard, D-103, D-104): the chats handed to
 * a person, who is handling each, and what the team does with them — claim or assign, reply
 * under each app's rules, keep notes, hand back to the AI, resolve, retry a failed send.
 * Everything runs in the account's own scope (RLS); the AI stays quiet while a chat is with a
 * person, and an AI reply written before the takeover is never sent (D-017).
 */

export type InboxFilter = 'waiting' | 'mine' | 'open' | 'done';

export type InboxErrorCode =
  | 'not_found'
  | 'claimed_by_other'
  | 'not_a_member'
  | 'blocked'
  | 'window_closed'
  | 'channel_off'
  | 'not_with_team'
  | 'not_failed'
  | 'account_paused'
  | 'invalid_input'
  // Saved replies (saved-replies.ts).
  | 'shortcut_taken'
  | 'too_many'
  // AI drafts (ai-draft.ts).
  | 'over_budget'
  | 'ai_unavailable'
  | 'nothing_to_answer'
  | 'no_draft';

export class InboxError extends Error {
  constructor(
    readonly code: InboxErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'InboxError';
  }
}

export interface InboxItem {
  conversationId: string;
  handoffId: string;
  botId: string;
  botName: string;
  channelType: ChannelType;
  contactName: string | null;
  reason: schema.HandoffReason;
  summary: string | null;
  waitingSince: Date;
  claimedBy: { id: string; name: string } | null;
  endedAt: Date | null;
  lastMessage: { text: string | null; author: string; at: Date } | null;
}

/** WhatsApp lets a business write freely only within 24 hours of the customer's last message. */
export const WHATSAPP_WINDOW_MS = 24 * 3_600_000;
/** How far back the "Done" tab looks. */
const DONE_DAYS = 7;
export const NOTE_MAX = 2_000;
export const AGENT_REPLY_MAX = 4_000;

/** Who may write to this person now, and if not, why — the composer shows the same. */
export function replyRule(row: {
  channelType: string;
  channelStatus: string;
  blockedAt: Date | null;
  lastInboundAt: Date | null;
  /** The account's state: nothing is sent while it is suspended or closing (D-108). */
  account?: { status: string; closesAt: Date | null };
  now?: Date;
}): { allowed: true } | { allowed: false; code: InboxErrorCode; message: string } {
  if (row.account && !accountAnswers(row.account)) {
    return {
      allowed: false,
      code: 'account_paused',
      message: 'This account is paused or being deleted: nothing can be sent from it.',
    };
  }
  if (row.blockedAt) {
    return {
      allowed: false,
      code: 'blocked',
      message: 'They blocked the bot: nothing can reach them.',
    };
  }
  if (row.channelStatus !== 'active') {
    return {
      allowed: false,
      code: 'channel_off',
      message: "This chat's channel is switched off or disconnected.",
    };
  }
  if (row.channelType === 'whatsapp') {
    const now = (row.now ?? new Date()).getTime();
    if (!row.lastInboundAt || now - row.lastInboundAt.getTime() > WHATSAPP_WINDOW_MS) {
      return {
        allowed: false,
        code: 'window_closed',
        message:
          "It's been over 24 hours since they last wrote. WhatsApp only allows approved templates now, which the inbox can't send (only booking reminders and updates use them).",
      };
    }
  }
  return { allowed: true };
}

export async function listInbox(
  db: Db,
  tenantId: string,
  input: { userId: string; filter: InboxFilter; botId?: string; limit?: number },
): Promise<InboxItem[]> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
  const done = input.filter === 'done';
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select({
        handoff: handoffs,
        botName: bots.name,
        channelType: channels.type,
        contactName: sql<string | null>`coalesce(${contacts.displayName}, ${contacts.username})`,
        claimerName: authUsers.name,
      })
      .from(handoffs)
      .innerJoin(conversations, eq(conversations.id, handoffs.conversationId))
      .innerJoin(bots, eq(bots.id, handoffs.botId))
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .leftJoin(authUsers, eq(authUsers.id, handoffs.claimedBy))
      .where(
        and(
          input.botId ? eq(handoffs.botId, input.botId) : undefined,
          done
            ? and(
                isNotNull(handoffs.endedAt),
                gt(handoffs.endedAt, new Date(Date.now() - DONE_DAYS * 86_400_000)),
              )
            : isNull(handoffs.endedAt),
          input.filter === 'waiting' ? isNull(handoffs.claimedBy) : undefined,
          input.filter === 'mine' ? eq(handoffs.claimedBy, input.userId) : undefined,
        ),
      )
      // Waiting longest first; finished most recently first.
      .orderBy(done ? desc(handoffs.endedAt) : asc(handoffs.createdAt))
      .limit(done ? limit * 2 : limit);
    // A chat handed over twice shows once in "Done": its latest handoff.
    const seen = new Set<string>();
    const unique = rows
      .filter((r) => !seen.has(r.handoff.conversationId) && seen.add(r.handoff.conversationId))
      .slice(0, limit);
    const ids = unique.map((r) => r.handoff.conversationId);
    const last = ids.length
      ? await tx
          .selectDistinctOn([messages.conversationId], {
            conversationId: messages.conversationId,
            text: messages.text,
            author: messages.author,
            at: messages.createdAt,
          })
          .from(messages)
          .where(inArray(messages.conversationId, ids))
          .orderBy(messages.conversationId, desc(messages.id))
      : [];
    const lastOf = new Map(last.map((m) => [m.conversationId, m]));
    return unique.map((r) => {
      const message = lastOf.get(r.handoff.conversationId);
      return {
        conversationId: r.handoff.conversationId,
        handoffId: r.handoff.id,
        botId: r.handoff.botId,
        botName: r.botName,
        channelType: r.channelType,
        contactName: r.contactName,
        reason: r.handoff.reason,
        summary: r.handoff.summary,
        waitingSince: r.handoff.createdAt,
        claimedBy:
          r.handoff.claimedBy && r.claimerName
            ? { id: r.handoff.claimedBy, name: r.claimerName }
            : null,
        endedAt: r.handoff.endedAt,
        lastMessage: message
          ? { text: message.text, author: message.author, at: message.at }
          : null,
      };
    });
  });
}

/** For the badge and browser notifications: chats waiting for anyone, and the person's own. */
export async function inboxCounts(
  db: Db,
  tenantId: string,
  userId: string,
): Promise<{ waiting: number; mine: number }> {
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({
        waiting: count(sql`CASE WHEN ${handoffs.claimedBy} IS NULL THEN 1 END`),
        mine: count(sql`CASE WHEN ${handoffs.claimedBy} = ${userId} THEN 1 END`),
      })
      .from(handoffs)
      .where(isNull(handoffs.endedAt));
    return { waiting: row?.waiting ?? 0, mine: row?.mine ?? 0 };
  });
}

/** The chat, locked so claims, takeovers and replies happen one at a time. */
async function lockChat(tx: TenantTx, conversationId: string) {
  const [row] = await tx
    .select({
      conversation: conversations,
      channelType: channels.type,
      channelStatus: channels.status,
      blockedAt: contacts.blockedAt,
      account: { status: tenants.status, closesAt: tenants.closesAt },
    })
    .from(conversations)
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .innerJoin(tenants, eq(tenants.id, conversations.tenantId))
    .where(eq(conversations.id, conversationId))
    .for('update', { of: conversations });
  if (!row) throw new InboxError('not_found', 'That conversation was not found.');
  return row;
}

async function openHandoffOf(tx: TenantTx, conversationId: string) {
  const [open] = await tx
    .select()
    .from(handoffs)
    .where(and(eq(handoffs.conversationId, conversationId), isNull(handoffs.endedAt)))
    .for('update');
  return open;
}

async function nameOf(tx: TenantTx, userId: string): Promise<string> {
  const [user] = await tx
    .select({ name: authUsers.name })
    .from(authUsers)
    .where(eq(authUsers.id, userId));
  return user?.name ?? 'Someone';
}

/**
 * Gives the chat to `userId`. A chat the AI is having is taken over first (a `taken_over`
 * handoff, D-017). Someone else's chat is refused unless `reassign` (owners and admins).
 */
async function giveTo(
  tx: TenantTx,
  tenantId: string,
  chat: Awaited<ReturnType<typeof lockChat>>,
  userId: string,
  options: { reassign?: boolean } = {},
): Promise<string> {
  const now = new Date();
  const open = await openHandoffOf(tx, chat.conversation.id);
  if (open) {
    if (open.claimedBy && open.claimedBy !== userId && !options.reassign) {
      throw new InboxError(
        'claimed_by_other',
        `${await nameOf(tx, open.claimedBy)} is already handling this chat.`,
      );
    }
    if (open.claimedBy !== userId) {
      await tx
        .update(handoffs)
        .set({ claimedBy: userId, claimedAt: now })
        .where(eq(handoffs.id, open.id));
    }
    return open.id;
  }
  await tx
    .update(conversations)
    .set({ mode: 'human', status: 'open' })
    .where(eq(conversations.id, chat.conversation.id));
  // The AI's replies still waiting to go out never will: the person speaks now (D-017).
  await tx
    .update(messages)
    .set({ status: 'cancelled', errorCode: 'human_took_over' })
    .where(
      and(
        eq(messages.conversationId, chat.conversation.id),
        eq(messages.author, 'ai'),
        eq(messages.status, 'queued'),
      ),
    );
  const [created] = await tx
    .insert(handoffs)
    .values({
      tenantId,
      botId: chat.conversation.botId,
      conversationId: chat.conversation.id,
      reason: 'taken_over',
      claimedBy: userId,
      claimedAt: now,
    })
    .returning({ id: handoffs.id });
  return created!.id;
}

/** "I'll take it." The first person wins; the next one is told who has it. */
export function claimConversation(
  db: Db,
  tenantId: string,
  input: { conversationId: string; userId: string },
): Promise<string> {
  return withTenant(db, tenantId, async (tx) =>
    giveTo(tx, tenantId, await lockChat(tx, input.conversationId), input.userId),
  );
}

/** Owners and admins give a chat to someone on the team. */
export function assignConversation(
  db: Db,
  tenantId: string,
  input: { conversationId: string; assigneeUserId: string },
): Promise<string> {
  return withTenant(db, tenantId, async (tx) => {
    const [member] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .where(eq(memberships.userId, input.assigneeUserId));
    if (!member) throw new InboxError('not_a_member', "That person isn't on this account's team.");
    return giveTo(tx, tenantId, await lockChat(tx, input.conversationId), input.assigneeUserId, {
      reassign: true,
    });
  });
}

/** Who is acting in the inbox, and whether they may take a chat from whoever has it. */
export interface InboxActor {
  userId: string;
  /** Owners and admins (inbox:assign): only they give a chat to someone else (T-103). */
  canAssign: boolean;
}

/**
 * Ends the chat's handoff: the AI answers again, and `resolve` also marks the chat done. A chat
 * someone else has claimed is theirs to end — unless an owner or admin steps in (T-103).
 */
async function endHandoff(
  db: Db,
  tenantId: string,
  conversationId: string,
  resolve: boolean,
  actor: InboxActor,
): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    const chat = await lockChat(tx, conversationId);
    if (!resolve && chat.conversation.mode !== 'human') {
      throw new InboxError('not_with_team', 'The AI is already handling this chat.');
    }
    const open = await openHandoffOf(tx, conversationId);
    if (open?.claimedBy && open.claimedBy !== actor.userId && !actor.canAssign) {
      throw new InboxError(
        'claimed_by_other',
        `${await nameOf(tx, open.claimedBy)} is handling this chat.`,
      );
    }
    await tx
      .update(handoffs)
      .set({ endedAt: new Date() })
      .where(and(eq(handoffs.conversationId, conversationId), isNull(handoffs.endedAt)));
    await tx
      .update(conversations)
      .set({ mode: 'ai', ...(resolve ? { status: 'resolved' as const } : {}) })
      .where(eq(conversations.id, conversationId));
  });
}

/** "Back to the AI": the bot answers this chat again. */
export const handBackToAi = (db: Db, tenantId: string, conversationId: string, actor: InboxActor) =>
  endHandoff(db, tenantId, conversationId, false, actor);

/** Done: the chat is resolved, and a new message from them opens it again, with the AI. */
export const resolveConversation = (
  db: Db,
  tenantId: string,
  conversationId: string,
  actor: InboxActor,
) => endHandoff(db, tenantId, conversationId, true, actor);

/**
 * A person from the team writes to the customer. It follows each app's rules (replyRule), and
 * replying claims the chat — or takes it over from the AI. Returns the queued message's ID:
 * the caller queues it for sending after the transaction commits.
 *
 * `aiDraft` is the AI draft the reply started from, as the inbox got it (ai-draft.ts): the reply
 * keeps how much of it was changed, a number, and the draft's ID — never the draft's text.
 */
export async function replyAsAgent(
  db: Db,
  tenantId: string,
  input: {
    conversationId: string;
    userId: string;
    text: string;
    aiDraft?: { id: string; text: string };
  },
): Promise<string> {
  const text = input.text.replace(/\r\n?/g, '\n').trim();
  if (!text || text.length > AGENT_REPLY_MAX) {
    throw new InboxError('invalid_input', `A reply is 1 to ${AGENT_REPLY_MAX} characters.`);
  }
  return withTenant(db, tenantId, async (tx) => {
    const chat = await lockChat(tx, input.conversationId);
    const rule = replyRule({ ...chat, lastInboundAt: chat.conversation.lastInboundAt });
    if (!rule.allowed) throw new InboxError(rule.code, rule.message);
    await giveTo(tx, tenantId, chat, input.userId);
    const aiDraft = input.aiDraft
      ? await draftEdit(tx, chat.conversation.id, input.aiDraft, text)
      : undefined;
    const messageId = await queueReply(tx, {
      tenantId,
      conversationId: chat.conversation.id,
      channelId: chat.conversation.channelId,
      // Typed as plain text: stored like our other replies, as escaped Telegram HTML.
      text: telegram.escapeHtml(text),
      purpose: 'conversation',
      author: 'agent',
      agent: { id: input.userId, name: await nameOf(tx, input.userId) },
      ...(aiDraft ? { aiDraft } : {}),
    });
    await tx
      .update(conversations)
      .set({ lastMessageAt: new Date() })
      .where(eq(conversations.id, chat.conversation.id));
    return messageId;
  });
}

/** A failed reply goes out again: back in the queue, from its first attempt. */
export async function retryFailedMessage(
  db: Db,
  tenantId: string,
  messageId: string,
): Promise<{ messageId: string; conversationId: string }> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(messages)
      .set({ status: 'queued', errorCode: null, attempts: 0 })
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.direction, 'outbound'),
          eq(messages.status, 'failed'),
        ),
      )
      .returning({ messageId: messages.id, conversationId: messages.conversationId }),
  );
  if (!row) throw new InboxError('not_failed', 'Only a reply that failed can be sent again.');
  return row;
}

export interface ConversationNote {
  id: string;
  text: string;
  author: { id: string; name: string } | null;
  createdAt: Date;
}

export async function addNote(
  db: Db,
  tenantId: string,
  input: { conversationId: string; userId: string; text: string },
): Promise<ConversationNote> {
  const text = input.text.trim();
  if (!text || text.length > NOTE_MAX) {
    throw new InboxError('invalid_input', `A note is 1 to ${NOTE_MAX} characters.`);
  }
  return withTenant(db, tenantId, async (tx) => {
    await lockChat(tx, input.conversationId);
    const [row] = await tx
      .insert(conversationNotes)
      .values({ tenantId, conversationId: input.conversationId, authorUserId: input.userId, text })
      .returning();
    return {
      id: row!.id,
      text: row!.text,
      author: { id: input.userId, name: await nameOf(tx, input.userId) },
      createdAt: row!.createdAt,
    };
  });
}

/** The inbox's side panel: the handoff, the team's notes, and whether a reply may go out. */
export async function conversationWork(db: Db, tenantId: string, conversationId: string) {
  return withTenant(db, tenantId, async (tx) => {
    const [chat] = await tx
      .select({
        conversation: conversations,
        channelType: channels.type,
        channelStatus: channels.status,
        blockedAt: contacts.blockedAt,
        account: { status: tenants.status, closesAt: tenants.closesAt },
      })
      .from(conversations)
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .innerJoin(tenants, eq(tenants.id, conversations.tenantId))
      .where(eq(conversations.id, conversationId));
    if (!chat) throw new InboxError('not_found', 'That conversation was not found.');
    const [handoff] = await tx
      .select({ handoff: handoffs, claimerName: authUsers.name })
      .from(handoffs)
      .leftJoin(authUsers, eq(authUsers.id, handoffs.claimedBy))
      .where(eq(handoffs.conversationId, conversationId))
      .orderBy(desc(handoffs.createdAt))
      .limit(1);
    const notes = await tx
      .select({ note: conversationNotes, authorName: authUsers.name })
      .from(conversationNotes)
      .leftJoin(authUsers, eq(authUsers.id, conversationNotes.authorUserId))
      .where(eq(conversationNotes.conversationId, conversationId))
      .orderBy(asc(conversationNotes.createdAt))
      .limit(200);
    const rule = replyRule({ ...chat, lastInboundAt: chat.conversation.lastInboundAt });
    return {
      mode: chat.conversation.mode,
      status: chat.conversation.status,
      handoff: handoff
        ? {
            id: handoff.handoff.id,
            reason: handoff.handoff.reason,
            note: handoff.handoff.note,
            summary: handoff.handoff.summary,
            createdAt: handoff.handoff.createdAt,
            endedAt: handoff.handoff.endedAt,
            claimedBy:
              handoff.handoff.claimedBy && handoff.claimerName
                ? { id: handoff.handoff.claimedBy, name: handoff.claimerName }
                : null,
          }
        : null,
      notes: notes.map((n): ConversationNote => ({
        id: n.note.id,
        text: n.note.text,
        author:
          n.note.authorUserId && n.authorName
            ? { id: n.note.authorUserId, name: n.authorName }
            : null,
        createdAt: n.note.createdAt,
      })),
      reply: rule.allowed
        ? { allowed: true as const }
        : { allowed: false as const, code: rule.code, message: rule.message },
    };
  });
}
