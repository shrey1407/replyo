import {
  createSavedReply,
  deleteSavedReply,
  draftReply,
  listSavedReplies,
  SAVED_REPLY_LIMITS,
  SavedReplyChange,
  SavedReplyInput,
  updateSavedReply,
} from '@replyo/core';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { idParam, readBody } from '../input.js';

/**
 * Two helpers for the person answering a chat in the inbox.
 *
 * - Saved replies: the account's stock answers. Everyone who works the inbox uses them; owners
 *   and admins write them (replies:manage). Each change is audited (in the core) and is a hint
 *   on the live connection, so other open tabs show it.
 * - AI drafts: the bot writes a reply to the chat for the person to check, change and send as
 *   usual (core/inbox/ai-draft.ts). It costs AI calls, so each person gets a few a minute.
 */

export function inboxHelperRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;
  const changed = (tenantId: string, savedReplyId: string) =>
    ctx.live.toAccount(tenantId, 'saved-reply.updated', { savedReplyId });
  // What a draft needs, and nothing more: no tools reach it from here either.
  const draftDeps = { db, llm: ctx.llm, ai: ctx.ai, embedding: ctx.embedding };

  return [
    {
      method: 'get',
      path: '/api/saved-replies',
      access: 'inbox:work',
      async handler(_req, res) {
        const { tenantId } = member(res);
        res.json({
          savedReplies: await listSavedReplies(db, tenantId),
          limits: SAVED_REPLY_LIMITS,
        });
      },
    },
    {
      method: 'post',
      path: '/api/saved-replies',
      access: 'replies:manage',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const reply = await createSavedReply(db, tenantId, {
          userId: user.id,
          reply: readBody(req, SavedReplyInput),
        });
        changed(tenantId, reply.id);
        res.status(201).json(reply);
      },
    },
    {
      method: 'patch',
      path: '/api/saved-replies/:savedReplyId',
      access: 'replies:manage',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const id = idParam(req, 'savedReplyId', 'That saved reply');
        const reply = await updateSavedReply(db, tenantId, {
          userId: user.id,
          id,
          change: readBody(req, SavedReplyChange),
        });
        changed(tenantId, reply.id);
        res.json(reply);
      },
    },
    {
      method: 'delete',
      path: '/api/saved-replies/:savedReplyId',
      access: 'replies:manage',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const id = idParam(req, 'savedReplyId', 'That saved reply');
        await deleteSavedReply(db, tenantId, { userId: user.id, id });
        changed(tenantId, id);
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/conversations/:conversationId/ai-draft',
      access: 'inbox:work',
      // A draft costs AI calls: a person working through chats is fine, a script is not.
      limit: { bucket: 'ai-draft', by: 'user', rule: { max: 30, windowSeconds: 600 } },
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        const draft = await draftReply(draftDeps, tenantId, { conversationId: id });
        // IDs only, never the draft.
        ctx.logger.info(
          { tenant_id: tenantId, user_id: user.id, conversation_id: id, draft_id: draft.id },
          'ai draft written',
        );
        res.json(draft);
      },
    },
  ];
}
