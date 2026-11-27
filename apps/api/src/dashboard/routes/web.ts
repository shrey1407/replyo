import {
  botPrivacyUrl,
  FetchRefusedError,
  getLiveBot,
  recordAudit,
  webChat,
  type Bot,
} from '@replyo/core';
import { schema, withTenant } from '@replyo/db';
import { and, eq, ne } from 'drizzle-orm';
import type { Request } from 'express';
import { renderSVG } from 'uqr';
import { z } from 'zod';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError } from '../http.js';
import { idParam, readBody } from '../input.js';

const { channels } = schema;

/**
 * Publishing a bot on the web (Phase 4's publish screen, on Phase 3's kit and keys): the web
 * chat on or off, the websites it may run on, API keys, the identity secret for logged-in
 * users, an install check for the script tag, and the builder's test chat.
 *
 * Keys and secrets are owner-only, like connecting channels: they put a bot where people are,
 * and revoking one cuts off every site that uses it. A secret key or an identity secret is
 * returned once, when it's made, and never again.
 */

const WebSettings = z
  .object({
    enabled: z.boolean().optional(),
    addOrigins: z.array(z.string().max(300)).max(20).optional(),
    removeOrigins: z.array(z.string().max(300)).max(20).optional(),
  })
  .strict();

const NewKey = z
  .object({
    kind: z.enum(['publishable', 'secret']),
    name: z.string().trim().max(80).optional(),
  })
  .strict();

const InstallCheck = z.object({ url: z.string().trim().min(1).max(2_000) }).strict();

const TestChat = z.object({ restart: z.boolean().optional() }).strict();

/** What the install check reports, in the words the dashboard shows. */
export type InstallCheckResult =
  | { status: 'installed'; origin: string }
  | { status: 'not_allowed'; origin: string }
  | { status: 'wrong_key'; origin: string }
  | { status: 'missing'; origin: string }
  | { status: 'unreachable'; reason: string };

/** The most of a page the install check fetches, and reads. */
const MAX_PAGE = 2_000_000;
const PUBLISHABLE_KEY = /^pk_[A-Za-z0-9_-]{32}$/;
const isSpace = (c: string | undefined) =>
  c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

/**
 * Finds the bubble's script tag in a page and the key it carries. The page is anyone's, so it
 * is read in one pass with plain string searches: no regular expression runs over it (a crafted
 * tag made the old patterns backtrack for minutes and stall the server, T-07). Each character
 * is looked at a bounded number of times, whatever the page holds.
 */
export function findBubble(html: string): { found: boolean; keys: string[] } {
  const page = html.length > MAX_PAGE ? html.slice(0, MAX_PAGE) : html;
  const keys: string[] = [];
  let found = false;
  let at = page.indexOf('<');
  while (at >= 0) {
    const after = page[at + 7];
    const isScript =
      page.slice(at + 1, at + 7).toLowerCase() === 'script' &&
      (after === undefined || after === '>' || after === '/' || isSpace(after));
    if (!isScript) {
      at = page.indexOf('<', at + 1);
      continue;
    }
    const end = page.indexOf('>', at + 7);
    if (end < 0) break;
    const attributes = attributesOf(page.slice(at + 7, end));
    if ((attributes.get('src') ?? '').toLowerCase().includes('/v1/bubble.js')) {
      found = true;
      const key = attributes.get('data-key');
      if (key && PUBLISHABLE_KEY.test(key)) keys.push(key);
    }
    // Whatever came before the tag's end belonged to it: carry on after it.
    at = page.indexOf('<', end + 1);
  }
  return { found, keys };
}

/** A tag's attributes (names in lower case; the first of a name wins), read in one pass. */
function attributesOf(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const skipSpace = (i: number) => {
    while (i < tag.length && (isSpace(tag[i]) || tag[i] === '/')) i += 1;
    return i;
  };
  let i = skipSpace(0);
  while (i < tag.length) {
    const nameStart = i;
    while (i < tag.length && !isSpace(tag[i]) && tag[i] !== '/' && tag[i] !== '=') i += 1;
    // A stray '=' with no name before it still moves the reading on.
    const name = tag.slice(nameStart, i).toLowerCase();
    i = skipSpace(i);
    let value = '';
    if (tag[i] === '=') {
      i += 1;
      while (i < tag.length && isSpace(tag[i])) i += 1;
      const quote = tag[i];
      if (quote === '"' || quote === "'") {
        const close = tag.indexOf(quote, i + 1);
        const stop = close < 0 ? tag.length : close;
        value = tag.slice(i + 1, stop);
        i = stop + 1;
      } else {
        const valueStart = i;
        while (i < tag.length && !isSpace(tag[i])) i += 1;
        value = tag.slice(valueStart, i);
      }
      i = skipSpace(i);
    }
    if (name && !attributes.has(name)) attributes.set(name, value);
  }
  return attributes;
}

const originOf = (value: string | undefined) => {
  try {
    return value ? new URL(value).origin : undefined;
  } catch {
    return undefined;
  }
};

export function webRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db, config } = ctx;
  const apiUrl = config.APP_BASE_URL.replace(/\/+$/, '');
  const dashboardOrigin = new URL(config.DASHBOARD_URL).origin;

  async function view(tenantId: string, bot: Bot) {
    const [channel] = await withTenant(db, tenantId, (tx) =>
      tx
        .select({ status: channels.status })
        .from(channels)
        .where(
          and(
            eq(channels.botId, bot.id),
            eq(channels.type, 'web'),
            ne(channels.status, 'disconnected'),
          ),
        ),
    );
    const [keys, identitySecrets] = await Promise.all([
      webChat.listApiKeys(db, tenantId, bot.id),
      webChat.listIdentitySecrets(db, tenantId, bot.id),
    ]);
    const link = `${apiUrl}/c/${encodeURIComponent(bot.handle)}`;
    return {
      // The web chat is on until someone switches it off (the channel appears on first use).
      enabled: !channel || channel.status === 'active',
      allowedOrigins: bot.allowedOrigins,
      apiUrl,
      bubbleUrl: `${apiUrl}/v1/bubble.js`,
      linkUrl: link,
      qrUrl: `${link}/qr.svg`,
      // The same QR code as the link page's, inline: the dashboard shows it as an image.
      qrSvg: renderSVG(link, { ecc: 'M', border: 2 }),
      live: bot.status === 'live',
      keys: keys.filter((k) => !k.revokedAt),
      identitySecrets,
    };
  }

  const audit = (
    tenantId: string,
    actorUserId: string,
    action: 'web.updated' | 'api_key.created' | 'api_key.revoked' | 'identity_secret.rotated',
    botId: string,
    details: Record<string, string | number | boolean | null | string[]> = {},
  ) =>
    recordAudit(db, {
      tenantId,
      actorUserId,
      action,
      targetType: 'bot',
      targetId: botId,
      details,
    });

  const botOf = (req: Request, tenantId: string) =>
    getLiveBot(db, tenantId, idParam(req, 'botId', 'That bot'));

  return [
    {
      method: 'get',
      path: '/api/bots/:botId/web',
      access: 'bots:read',
      async handler(req, res) {
        const { tenantId } = member(res);
        res.json(await view(tenantId, await botOf(req, tenantId)));
      },
    },
    {
      method: 'patch',
      path: '/api/bots/:botId/web',
      access: 'channels:manage',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const change = readBody(req, WebSettings);
        if (change.addOrigins?.length || change.removeOrigins?.length) {
          // Every origin is checked first: one bad one changes nothing.
          await webChat.updateWebOrigins(db, tenantId, bot.id, {
            add: change.addOrigins,
            remove: change.removeOrigins,
          });
        }
        if (change.enabled !== undefined) {
          await webChat.setWebChatEnabled(db, tenantId, bot.id, change.enabled);
        }
        await audit(tenantId, user.id, 'web.updated', bot.id, {
          ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
          ...(change.addOrigins?.length ? { added: change.addOrigins } : {}),
          ...(change.removeOrigins?.length ? { removed: change.removeOrigins } : {}),
        });
        ctx.live.toAccount(tenantId, 'bot.updated', { botId: bot.id });
        res.json(await view(tenantId, await getLiveBot(db, tenantId, bot.id)));
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/keys',
      access: 'channels:manage',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const input = readBody(req, NewKey);
        const created = await webChat.createApiKey(db, tenantId, bot.id, input);
        await audit(tenantId, user.id, 'api_key.created', bot.id, {
          kind: input.kind,
          keyId: created.info.id,
        });
        // A secret key is shown this once; only its last four characters are kept readable.
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json(created);
      },
    },
    {
      method: 'delete',
      path: '/api/bots/:botId/keys/:keyId',
      access: 'channels:manage',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const keyId = idParam(req, 'keyId', 'That key');
        const revoked = await webChat.revokeApiKey(db, tenantId, bot.id, keyId);
        if (!revoked) throw new HttpError(404, 'not_found', 'That key was not found.');
        await audit(tenantId, user.id, 'api_key.revoked', bot.id, {
          kind: revoked.kind,
          keyId,
        });
        res.json(revoked);
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/identity-secret',
      access: 'channels:manage',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        // The old secret keeps working for a while, so signed-in users aren't logged out.
        const rotated = await webChat.rotateIdentitySecret(db, ctx.keyring, tenantId, bot.id);
        await audit(tenantId, user.id, 'identity_secret.rotated', bot.id, {
          secretId: rotated.info.id,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json(rotated);
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/web/check',
      access: 'bots:read',
      body: 'json',
      // It fetches someone's page: a few a minute is plenty.
      limit: { bucket: 'install-check', by: 'user', rule: { max: 10, windowSeconds: 60 } },
      async handler(req, res) {
        const { tenantId } = member(res);
        const bot = await botOf(req, tenantId);
        const { url } = readBody(req, InstallCheck);
        const address = /^https?:\/\//i.test(url) ? url : `https://${url}`;
        let result: InstallCheckResult;
        try {
          const page = await ctx.fetcher(address, {
            maxBytes: MAX_PAGE,
            timeoutMs: 8_000,
            accept: 'text/html,application/xhtml+xml',
          });
          const origin = new URL(page.url).origin;
          const bubble = findBubble(page.body.toString('utf8'));
          const keys = (await webChat.listApiKeys(db, tenantId, bot.id)).flatMap((k) =>
            k.kind === 'publishable' && !k.revokedAt && k.publishableKey ? [k.publishableKey] : [],
          );
          if (page.status >= 400) {
            result = { status: 'unreachable', reason: `the page answered ${page.status}` };
          } else if (!bubble.found) {
            result = { status: 'missing', origin };
          } else if (!bubble.keys.some((k) => keys.includes(k))) {
            result = { status: 'wrong_key', origin };
          } else if (!webChat.originAllowed(origin, bot.allowedOrigins)) {
            result = { status: 'not_allowed', origin };
          } else {
            result = { status: 'installed', origin };
          }
        } catch (err) {
          if (!(err instanceof FetchRefusedError)) throw err;
          // Only a mistake in the address itself is named. Anything about reaching the host (no
          // such name, a private address, no answer) gets one answer, so the check can't be used
          // to map names inside our network; the real reason goes to the logs.
          const fixable = err.reason === 'bad_url' || err.reason === 'blocked_port';
          if (!fixable) {
            (res.locals.log ?? ctx.logger).info(
              { reason: err.reason, status: err.status },
              'install check could not fetch the page',
            );
          }
          result = {
            status: 'unreachable',
            reason: fixable ? err.message : "We couldn't reach that address.",
          };
        }
        res.json(result);
      },
    },
    {
      method: 'post',
      path: '/api/bots/:botId/test-chat',
      access: 'bots:write',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const bot = await botOf(req, tenantId);
        const { restart } = readBody(req, TestChat);
        if (restart) await webChat.resetTestChat(db, { tenantId, botId: bot.id, userId: user.id });
        // The session belongs to the page that asked: the dashboard (its Origin was checked).
        const origin = originOf(req.get('origin')) ?? dashboardOrigin;
        const started = await webChat.startTestChat(db, {
          tenantId,
          botId: bot.id,
          userId: user.id,
          name: user.name,
          origin,
        });
        res.setHeader('Cache-Control', 'no-store');
        // The dashboard reaches the chat API on its own origin (D-072): no address needed.
        res.status(201).json({
          token: started.token,
          expiresAt: started.expiresAt.toISOString(),
          conversationId: started.conversationId,
          bot: {
            ...started.bot,
            privacyUrl: botPrivacyUrl(config.PRIVACY_POLICY_URL, bot.handle),
          },
        });
      },
    },
  ];
}
