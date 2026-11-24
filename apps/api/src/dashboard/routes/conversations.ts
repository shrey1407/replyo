import { costsByDay, getConversation, listConversations, listMessages } from '@replyo/core';
import { isUuid } from '@replyo/shared';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError, queryString } from '../http.js';
import { idParam } from '../input.js';

/** Conversations across every bot and channel, their messages, and AI costs per day. */
export function conversationRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;

  return [
    {
      method: 'get',
      path: '/api/conversations',
      access: 'conversations:read',
      async handler(req, res) {
        const botId = queryString(req.query.botId);
        const q = queryString(req.query.q);
        const cursor = queryString(req.query.cursor);
        const page = await listConversations(db, member(res).tenantId, {
          ...(botId && isUuid(botId) ? { botId } : {}),
          ...(q ? { q } : {}),
          ...(cursor ? { cursor } : {}),
        });
        res.json(page);
      },
    },
    {
      method: 'get',
      path: '/api/conversations/:conversationId',
      access: 'conversations:read',
      async handler(req, res) {
        const id = idParam(req, 'conversationId', 'That conversation');
        const conversation = await getConversation(db, member(res).tenantId, id);
        // Another account's ID looks exactly like one that doesn't exist (EC-I01).
        if (!conversation)
          throw new HttpError(404, 'not_found', 'That conversation was not found.');
        res.json(conversation);
      },
    },
    {
      method: 'get',
      path: '/api/conversations/:conversationId/messages',
      access: 'conversations:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const id = idParam(req, 'conversationId', 'That conversation');
        if (!(await getConversation(db, tenantId, id))) {
          throw new HttpError(404, 'not_found', 'That conversation was not found.');
        }
        const before = queryString(req.query.before);
        res.json(await listMessages(db, tenantId, id, before ? { before } : {}));
      },
    },
    {
      method: 'get',
      path: '/api/costs',
      access: 'costs:read',
      async handler(req, res) {
        const botId = queryString(req.query.botId);
        const days = Number(queryString(req.query.days) ?? 30);
        res.json(
          await costsByDay(db, member(res).tenantId, {
            days: Number.isFinite(days) ? days : 30,
            ...(botId && isUuid(botId) ? { botId } : {}),
          }),
        );
      },
    },
  ];
}
