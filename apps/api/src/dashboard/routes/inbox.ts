import {
  addNote,
  AGENT_REPLY_MAX,
  assignConversation,
  claimConversation,
  conversationWork,
  fetchMessageMedia,
  handBackToAi,
  inboxCounts,
  leadsCsv,
  listInbox,
  listLeads,
  listMembers,
  NOTE_MAX,
  replyAsAgent,
  resolveConversation,
  retryFailedMessage,
} from '@replyo/core';
import { isUuid } from '@replyo/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { can, member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { queryString } from '../http.js';
import { idParam, readBody } from '../input.js';

/**
 * The team inbox and the leads list (Phase 5's screens on Phase 4's dashboard, D-103, D-104).
 * Everyone on the team works the inbox; owners and admins also give chats to someone, and see
 * the leads. Every change is a hint on the live connection, so other screens catch up.
 */

const Reply = z
  .object({
    text: z.string().min(1).max(AGENT_REPLY_MAX),
    // The AI draft the reply started from (inbox-helpers.ts), as the browser got it: the reply
    // keeps only how much of it was changed, worked out here, never the draft's text.
    aiDraft: z
      .object({ id: z.uuid(), text: z.string().min(1).max(AGENT_REPLY_MAX) })
      .strict()
      .optional(),
  })
  .strict();
const Note = z.object({ text: z.string().min(1).max(NOTE_MAX) }).strict();
const Assign = z.object({ userId: z.string().uuid() }).strict();
const FILTERS = ['waiting', 'mine', 'open', 'done'] as const;

export function inboxRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db, config } = ctx;
  const mediaDeps = {
    db,
    keyring: ctx.keyring,
    telegramBaseUrl: config.TELEGRAM_API_BASE_URL,
    whatsapp: {
      graphBaseUrl: config.META_GRAPH_BASE_URL,
      apiVersion: config.META_GRAPH_API_VERSION,
    },
  };
  const changed = (tenantId: string, conversationId: string) =>
    ctx.live.toAccount(tenantId, 'conversation.updated', { conversationId });
  const botFilter = (value: unknown) => {
    const botId = queryString(value);
    return botId && isUuid(botId) ? botId : undefined;
  };

  return [
    {
      method: 'get',
      path: '/api/inbox',
      access: 'conversations:read',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const asked = queryString(req.query.filter);
        const filter = FILTERS.find((f) => f === asked) ?? 'waiting';
        const items = await listInbox(db, tenantId, {
          userId: user.id,
          filter,
          botId: botFilter(req.query.botId),
        });
        res.json({ filter, items });
      },
    },
    {
      method: 'get',
      path: '/api/inbox/counts',
      access: 'conversations:read',
      async handler(_req, res) {
        const { tenantId, user } = member(res);
        res.json(await inboxCounts(db, tenantId, user.id));
      },
    },
    {
      method: 'get',
      path: '/api/conversations/:conversationId/work',
      access: 'conversations:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        const [work, team] = await Promise.all([
          conversationWork(db, tenantId, id),
          listMembers(db, tenantId),
        ]);
        res.json({ ...work, team: team.map((m) => ({ id: m.userId, name: m.name })) });
      },
    },
    {
      method: 'post',
      path: '/api/conversations/:conversationId/claim',
      access: 'inbox:work',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        await claimConversation(db, tenantId, { conversationId: id, userId: user.id });
        changed(tenantId, id);
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/conversations/:conversationId/hand-back',
      access: 'inbox:work',
      async handler(req, res) {
        const { tenantId, user, role } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        await handBackToAi(db, tenantId, id, {
          userId: user.id,
          canAssign: can(role, 'inbox:assign'),
        });
        changed(tenantId, id);
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/conversations/:conversationId/resolve',
      access: 'inbox:work',
      async handler(req, res) {
        const { tenantId, user, role } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        await resolveConversation(db, tenantId, id, {
          userId: user.id,
          canAssign: can(role, 'inbox:assign'),
        });
        changed(tenantId, id);
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/conversations/:conversationId/assign',
      access: 'inbox:assign',
      body: 'json',
      async handler(req, res) {
        const { tenantId } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        const { userId } = readBody(req, Assign);
        await assignConversation(db, tenantId, { conversationId: id, assigneeUserId: userId });
        changed(tenantId, id);
        res.json({ ok: true });
      },
    },
    {
      method: 'post',
      path: '/api/conversations/:conversationId/reply',
      access: 'inbox:work',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        const { text, aiDraft } = readBody(req, Reply);
        const messageId = await replyAsAgent(db, tenantId, {
          conversationId: id,
          userId: user.id,
          text,
          ...(aiDraft ? { aiDraft } : {}),
        });
        await ctx.queueSend(tenantId, messageId);
        changed(tenantId, id);
        res.status(201).json({ messageId });
      },
    },
    {
      method: 'post',
      path: '/api/conversations/:conversationId/notes',
      access: 'inbox:work',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        const { text } = readBody(req, Note);
        const note = await addNote(db, tenantId, { conversationId: id, userId: user.id, text });
        changed(tenantId, id);
        res.status(201).json(note);
      },
    },
    {
      method: 'post',
      path: '/api/messages/:messageId/retry',
      access: 'inbox:work',
      async handler(req, res) {
        const { tenantId } = member(res);
        const retried = await retryFailedMessage(
          db,
          tenantId,
          idParam(req, 'messageId', 'That message'),
        );
        await ctx.queueSend(tenantId, retried.messageId);
        changed(tenantId, retried.conversationId);
        res.json({ ok: true });
      },
    },
    {
      // A photo or file a customer sent, fetched from the app now (D-105): nothing is stored.
      method: 'get',
      path: '/api/messages/:messageId/media',
      access: 'conversations:read',
      limit: { bucket: 'media', by: 'user', rule: { max: 120, windowSeconds: 60 } },
      async handler(req, res) {
        const { tenantId } = member(res);
        const file = await fetchMessageMedia(
          mediaDeps,
          tenantId,
          idParam(req, 'messageId', 'That message'),
        );
        const ascii = file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.setHeader('Content-Type', file.contentType);
        res.setHeader(
          'Content-Disposition',
          `${file.picture ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
        );
        // Never run as a page, whatever is inside (T-106).
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        // A customer's photo stays out of every cache, the browser's too (T-108).
        res.setHeader('Cache-Control', 'no-store');
        res.send(file.body);
      },
    },
    {
      method: 'get',
      path: '/api/leads',
      access: 'leads:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const leads = await listLeads(db, tenantId, botFilter(req.query.botId), { limit: 500 });
        res.setHeader('Cache-Control', 'no-store');
        res.json({ leads });
      },
    },
    {
      method: 'get',
      path: '/api/leads/export',
      access: 'leads:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const leads = await listLeads(db, tenantId, botFilter(req.query.botId));
        sendCsv(res, `leads-${new Date().toISOString().slice(0, 10)}.csv`, leadsCsv(leads));
      },
    },
  ];
}

/** A download, never shown in the page (formulas in cells are defused by leadsCsv, T-86). */
export function sendCsv(res: Response, filename: string, csv: string) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(csv);
}
