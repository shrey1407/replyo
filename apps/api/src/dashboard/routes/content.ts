import {
  addFaqs,
  addFileSource,
  addTextSource,
  addWebsiteSource,
  answerGap,
  closeGap,
  getLiveBot,
  gonePagesOf,
  listFaqs,
  listGaps,
  listSources,
  recordAudit,
  removeFaq,
  removeSource,
  resyncSource,
  SOURCE_LIMITS,
  type GonePage,
  type Source,
} from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { and, eq } from 'drizzle-orm';
import type { Request } from 'express';
import { z } from 'zod';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError } from '../http.js';
import { idParam, readBody } from '../input.js';

/**
 * A bot's content and its gap list (ARCHITECTURE §7). Saving is quick; the `ingest` worker
 * reads, cuts and embeds afterwards, and the browser hears about each step live (D-020).
 */

/**
 * What the content tab shows about a source; the text itself stays on the server. A website
 * also says it is read again every week, and which of its pages have gone since they were read
 * (a few, newest first, and how many in all).
 */
export function sourceView(source: Source, gone?: { count: number; pages: GonePage[] }) {
  return {
    id: source.id,
    kind: source.kind,
    title: source.title,
    status: source.status,
    // Written for people (ExtractError messages, INGEST_FAILED_ON_OUR_SIDE).
    error: source.error,
    url: source.url,
    fileName: source.fileName,
    stats: source.stats,
    revision: source.revision,
    lastSyncedAt: source.lastSyncedAt,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    ...(source.kind === 'website'
      ? {
          checkedWeekly: true,
          gonePages: {
            count: gone?.count ?? 0,
            pages: (gone?.pages ?? []).map((page) => ({
              url: page.url,
              goneAt: page.goneAt,
              httpStatus: page.httpStatus,
            })),
          },
        }
      : {}),
  };
}

export function contentRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;

  /** The bot in the URL, which must be a live bot of the session's account. */
  async function botOf(req: Request, tenantId: string) {
    return getLiveBot(db, tenantId, idParam(req, 'botId', 'That bot'));
  }

  /** Saved: queue the reading, tell the browsers, write it down. */
  async function saved(
    tenantId: string,
    userId: string,
    source: Source,
    action: 'content.added' | 'content.resynced',
  ) {
    await ctx.queueRead(source);
    ctx.live.toAccount(tenantId, 'source.updated', { botId: source.botId, sourceId: source.id });
    await recordAudit(db, {
      tenantId,
      actorUserId: userId,
      action,
      targetType: 'source',
      targetId: source.id,
      details: { kind: source.kind },
    });
  }

  async function sourceOf(tenantId: string, botId: string, sourceId: string) {
    const [source] = await withTenant(db, tenantId, (tx) =>
      tx
        .select()
        .from(schema.kbSources)
        .where(and(eq(schema.kbSources.id, sourceId), eq(schema.kbSources.botId, botId))),
    );
    if (!source) throw new HttpError(404, 'not_found', 'That source was not found.');
    return source;
  }

  async function gapOf(tenantId: string, botId: string, gapId: string) {
    const [gap] = await withTenant(db, tenantId, (tx) =>
      tx
        .select({ id: schema.knowledgeGaps.id })
        .from(schema.knowledgeGaps)
        .where(and(eq(schema.knowledgeGaps.id, gapId), eq(schema.knowledgeGaps.botId, botId))),
    );
    if (!gap) throw new HttpError(404, 'not_found', 'That question was not found.');
    return gap;
  }

  return [
    {
      method: 'get',
      path: '/api/bots/:botId/sources',
      access: 'content:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const bot = await botOf(req, tenantId);
        const sources = await listSources(db, tenantId, bot.id);
        const gone = await gonePagesOf(
          db,
          tenantId,
          sources.filter((s) => s.kind === 'website').map((s) => s.id),
        );
        res.json({
          sources: sources.map((s) => sourceView(s, gone.get(s.id))),
          limits: SOURCE_LIMITS,
        });
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/sources/text',
      access: 'content:write',
      body: 'large-json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const input = readBody(
          req,
          z.object({ title: z.string().max(500), text: z.string().max(400_000) }).strict(),
        );
        const source = await addTextSource(db, tenantId, bot.id, input);
        await saved(tenantId, user.id, source, 'content.added');
        res.status(201).json(sourceView(source));
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/sources/faqs',
      access: 'content:write',
      body: 'large-json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const { items } = readBody(
          req,
          z
            .object({
              items: z
                .array(z.object({ question: z.string(), answer: z.string() }).strict())
                .min(1)
                .max(SOURCE_LIMITS.maxFaqsPerBot),
            })
            .strict(),
        );
        const source = await addFaqs(db, tenantId, bot.id, items);
        await saved(tenantId, user.id, source, 'content.added');
        res.status(201).json(sourceView(source));
      },
    },
    {
      // The file's bytes are the body; its name comes in a header. The name is only ever a
      // label: it never becomes a path (T-08), and the bytes decide the type (EC-E11).
      method: 'post',
      path: '/api/bots/:botId/sources/file',
      access: 'content:write',
      body: 'file',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          throw new HttpError(400, 'invalid_input', 'Choose a file to upload.');
        }
        let fileName = 'file';
        try {
          fileName = decodeURIComponent(req.get('x-file-name') ?? 'file');
        } catch {
          // A malformed name is just "file".
        }
        const source = await addFileSource(db, tenantId, bot.id, { fileName, bytes: req.body });
        await saved(tenantId, user.id, source, 'content.added');
        res.status(201).json(sourceView(source));
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/sources/website',
      access: 'content:write',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const { url } = readBody(req, z.object({ url: z.string().max(2_000) }).strict());
        const source = await addWebsiteSource(db, tenantId, bot.id, { url });
        await saved(tenantId, user.id, source, 'content.added');
        res.status(201).json(sourceView(source));
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/sources/:sourceId/resync',
      access: 'content:write',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const owned = await sourceOf(tenantId, bot.id, idParam(req, 'sourceId', 'That source'));
        const source = await resyncSource(db, tenantId, owned.id);
        await saved(tenantId, user.id, source, 'content.resynced');
        const gone = await gonePagesOf(db, tenantId, source.kind === 'website' ? [source.id] : []);
        res.json(sourceView(source, gone.get(source.id)));
      },
    },
    {
      method: 'delete',
      path: '/api/bots/:botId/sources/:sourceId',
      access: 'content:write',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const owned = await sourceOf(tenantId, bot.id, idParam(req, 'sourceId', 'That source'));
        await removeSource(db, tenantId, owned.id);
        ctx.live.toAccount(tenantId, 'source.updated', { botId: bot.id, sourceId: owned.id });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'content.removed',
          targetType: 'source',
          targetId: owned.id,
          details: { kind: owned.kind },
        });
        res.json({ ok: true });
      },
    },
    {
      method: 'get',
      path: '/api/bots/:botId/faqs',
      access: 'content:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const bot = await botOf(req, tenantId);
        const faqs = await listFaqs(db, tenantId, bot.id);
        res.json({
          faqs: faqs.map((f) => ({
            id: f.id,
            question: f.question,
            answer: f.answer,
            createdAt: f.createdAt,
          })),
        });
      },
    },
    {
      method: 'delete',
      path: '/api/bots/:botId/faqs/:faqId',
      access: 'content:write',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const source = await removeFaq(db, tenantId, bot.id, idParam(req, 'faqId', 'That pair'));
        if (source) await ctx.queueRead(source);
        ctx.live.toAccount(tenantId, 'source.updated', { botId: bot.id });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'content.removed',
          targetType: 'faq',
          targetId: idParam(req, 'faqId'),
        });
        res.json({ ok: true });
      },
    },
    {
      method: 'get',
      path: '/api/bots/:botId/gaps',
      access: 'content:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        const bot = await botOf(req, tenantId);
        const gaps = await listGaps(db, tenantId, bot.id, 100);
        res.json({
          gaps: gaps.map((g) => ({
            id: g.id,
            // Already stripped of card numbers, phone numbers and emails when it was saved.
            question: g.question,
            searchQuery: g.queryEn,
            timesAsked: g.timesAsked,
            lastAskedAt: g.lastAskedAt,
          })),
        });
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/gaps/:gapId/answer',
      access: 'content:write',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const gap = await gapOf(tenantId, bot.id, idParam(req, 'gapId', 'That question'));
        const { answer } = readBody(req, z.object({ answer: z.string().max(4_000) }).strict());
        const source = await answerGap(db, tenantId, gap.id, answer);
        await ctx.queueRead(source);
        ctx.live.toAccount(tenantId, 'gap.updated', { botId: bot.id });
        ctx.live.toAccount(tenantId, 'source.updated', { botId: bot.id, sourceId: source.id });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'gap.answered',
          targetType: 'gap',
          targetId: gap.id,
        });
        res.json({ ok: true, source: sourceView(source) });
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/gaps/:gapId/dismiss',
      access: 'content:write',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const gap = await gapOf(tenantId, bot.id, idParam(req, 'gapId', 'That question'));
        await closeGap(db, tenantId, gap.id, 'dismissed');
        ctx.live.toAccount(tenantId, 'gap.updated', { botId: bot.id });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'gap.dismissed',
          targetType: 'gap',
          targetId: gap.id,
        });
        res.json({ ok: true });
      },
    },
  ];
}
