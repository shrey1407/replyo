import {
  bookingsCsv,
  bookingsReport,
  CHANNEL_TYPES,
  costliestChats,
  costRows,
  costsCsv,
  insightsCsv,
  insightsFor,
  type InsightsChannel,
  type InsightsQuery,
} from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { isUuid } from '@replyo/shared';
import type { Request } from 'express';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { queryString } from '../http.js';
import { sendCsv } from './inbox.js';

/**
 * Insights and costs (Phase 6, D-112, D-113): how the bots are doing and what they cost, per
 * period, bot and app, with each figure's definition, and CSV downloads. Owners and admins.
 * Bookings have a section of their own (docs/BOOKINGS.md §16), per bot and period: bookings
 * aren't in one app, so the app filter doesn't apply to it.
 */

function query(req: Request): InsightsQuery {
  const days = Number(queryString(req.query.days) ?? 30);
  const botId = queryString(req.query.botId);
  const channel = queryString(req.query.channel);
  return {
    days: days === 7 || days === 90 ? days : 30,
    ...(botId && isUuid(botId) ? { botId } : {}),
    ...(channel && (CHANNEL_TYPES as readonly string[]).includes(channel)
      ? { channel: channel as InsightsChannel }
      : {}),
  };
}

export function insightsRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;

  /** Bots by ID, for the CSVs (a deleted bot keeps its name). */
  async function botNames(tenantId: string) {
    const rows = await withTenant(db, tenantId, (tx) =>
      tx.select({ id: schema.bots.id, name: schema.bots.name }).from(schema.bots),
    );
    const names = new Map(rows.map((r) => [r.id, r.name]));
    return (id: string | null) => (id ? (names.get(id) ?? 'A deleted bot') : 'Not tied to a bot');
  }
  const today = () => new Date().toISOString().slice(0, 10);

  return [
    {
      method: 'get',
      path: '/api/insights',
      access: 'insights:read',
      async handler(req, res) {
        res.json(await insightsFor(db, member(res).tenantId, query(req)));
      },
    },
    {
      method: 'get',
      path: '/api/insights.csv',
      access: 'insights:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const data = await insightsFor(db, tenantId, query(req));
        sendCsv(res, `insights-${today()}.csv`, insightsCsv(data, await botNames(tenantId)));
      },
    },
    {
      method: 'get',
      path: '/api/insights/bookings',
      access: 'insights:read',
      async handler(req, res) {
        res.json(await bookingsReport(db, member(res).tenantId, query(req)));
      },
    },
    {
      method: 'get',
      path: '/api/insights/bookings.csv',
      access: 'insights:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const data = await bookingsReport(db, tenantId, query(req));
        sendCsv(res, `bookings-${today()}.csv`, bookingsCsv(data, await botNames(tenantId)));
      },
    },
    {
      method: 'get',
      path: '/api/costs.csv',
      access: 'costs:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const data = await costRows(db, tenantId, query(req));
        sendCsv(res, `costs-${today()}.csv`, costsCsv(data, await botNames(tenantId)));
      },
    },
    {
      method: 'get',
      path: '/api/costs/chats',
      access: 'costs:read',
      async handler(req, res) {
        res.json({ chats: await costliestChats(db, member(res).tenantId, query(req)) });
      },
    },
  ];
}
