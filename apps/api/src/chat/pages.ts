import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBotHandle, webChat } from '@replyo/core';
import { schema, withTenant, type Db } from '@replyo/db';
import type { Logger } from '@replyo/observability';
import { eq } from 'drizzle-orm';
import { Router, type Response } from 'express';
import type pg from 'pg';
import { renderSVG } from 'uqr';
import { originOf } from './http.js';

/**
 * The web chat's pages (ARCHITECTURE §18.10, D-047, D-068), served by the api next to the chat
 * API — one origin, so the pages call it without CORS:
 *
 *   GET /v1/bubble.js           the loader a website embeds with a script tag
 *   GET /v1/bubble/config?key=  may this site show the bubble? (its Origin, against the key's list)
 *   GET /v1/frame?key=&parent=  the bubble's iframe page; browsers show it only inside the bot's
 *                               allowed sites (Content-Security-Policy: frame-ancestors, EC-P01)
 *   GET /v1/assets/<file>       the pages' scripts
 *   GET /c/<handle>             a bot's shareable link page
 *   GET /c/<handle>/qr.svg      its QR code
 *
 * Every page gets a strict CSP: scripts only from here (and Cloudflare Turnstile), styles only
 * from here or with this response's nonce, connections only to here (T-35).
 */

const { bots } = schema;
const ASSETS = new Set(['frame.js', 'link.js']);
const ACCENT = /^#[0-9a-f]{3,8}$/i;
/** A query parameter as plain text (Express also parses arrays and objects). */
const param = (value: unknown) => (typeof value === 'string' ? value : '');

export interface WebPagesDependencies {
  pool: pg.Pool;
  db: Db;
  logger: Logger;
  /** Replyo's public origin: the link pages' address, and what their QR codes point to. */
  publicOrigin: string;
  /** Where the built web-chat files are (apps/web-chat/dist); found automatically. */
  assetsDir?: string;
}

/** The built web-chat files: next to a bundled api (dist/web-chat), or in the source tree. */
export function findWebChatAssets(): string | undefined {
  const candidates = [
    fileURLToPath(new URL('./web-chat/', import.meta.url)),
    fileURLToPath(new URL('../../../web-chat/dist/', import.meta.url)),
  ];
  return candidates.find((dir) => existsSync(path.join(dir, 'bubble.js')));
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

function pagePolicy(nonce: string, frameAncestors: string) {
  return [
    "default-src 'none'",
    "script-src 'self' https://challenges.cloudflare.com",
    `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    'frame-src https://challenges.cloudflare.com',
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

function sendPage(
  res: Response,
  options: { status?: number; frameAncestors: string; title: string; body: string; head?: string },
  nonce: string,
) {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', pagePolicy(nonce, options.frameAncestors));
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'no-store');
  res
    .status(options.status ?? 200)
    .type('html')
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` +
        `<meta name="robots" content="noindex"><title>${escapeHtml(options.title)}</title>` +
        `${options.head ?? ''}</head><body>${options.body}</body></html>`,
    );
}

const accentOf = (appearance: Record<string, unknown> | undefined) => {
  const value = appearance?.accentColor;
  return typeof value === 'string' && ACCENT.test(value) ? value : undefined;
};

export function webPagesRouter(deps: WebPagesDependencies): Router {
  const router = Router();
  const assets = deps.assetsDir ?? findWebChatAssets();
  if (!assets) {
    deps.logger.warn(
      'web chat files not built: run pnpm --filter @replyo/web-chat build (the bubble and link pages answer 503)',
    );
  }
  const notBuilt = (res: Response) => res.status(503).type('text').send('Web chat not built.');

  /** Our own few files, by fixed name: read directly, never a path from the request. */
  const script = (res: Response, file: string) =>
    readFile(path.join(assets!, file)).then(
      (body) => void res.type('application/javascript').send(body),
      () => notBuilt(res),
    );

  router.get('/v1/bubble.js', async (_req, res) => {
    if (!assets) return notBuilt(res);
    // Loaded by other sites' pages: allowed across origins.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=300');
    await script(res, 'bubble.js');
  });

  router.get('/v1/assets/:file', async (req, res) => {
    const file = String(req.params.file);
    if (!assets || !ASSETS.has(file)) return res.status(404).end();
    res.setHeader('Cache-Control', 'public, max-age=300');
    await script(res, file);
  });

  // The loader asks first, and draws nothing on a site that isn't on the list (EC-P01).
  router.get('/v1/bubble/config', async (req, res) => {
    const key = await webChat.resolveApiKey(deps.pool, param(req.query.key));
    const origin = originOf(req);
    if (!key || key.kind !== 'publishable') {
      return res.status(404).json({ error: 'not_found', message: 'Unknown key.' });
    }
    if (!origin || !webChat.originAllowed(origin, key.allowedOrigins)) {
      return res.status(403).json({
        error: 'origin_not_allowed',
        message: "This site isn't on the bot's list of allowed websites.",
      });
    }
    const [bot] = await withTenant(deps.db, key.tenantId, (tx) =>
      tx
        .select({ name: bots.name, appearance: bots.appearance })
        .from(bots)
        .where(eq(bots.id, key.botId)),
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ name: bot?.name ?? '', accentColor: accentOf(bot?.appearance) ?? null });
  });

  router.get('/v1/frame', async (req, res) => {
    const nonce = randomBytes(16).toString('base64');
    const key = await webChat.resolveApiKey(deps.pool, param(req.query.key));
    const parent = param(req.query.parent);
    if (!key || key.kind !== 'publishable' || !assets) {
      return sendPage(
        res,
        { status: 404, frameAncestors: "'none'", title: 'Not found', body: '<p>Not found.</p>' },
        nonce,
      );
    }
    // Browsers show this page only inside the bot's own sites, and it talks only to its opener.
    const frameAncestors = webChat.frameAncestors(key.allowedOrigins);
    if (!webChat.originAllowed(parent, key.allowedOrigins)) {
      return sendPage(
        res,
        { status: 403, frameAncestors, title: 'Not allowed', body: '<p>Not allowed here.</p>' },
        nonce,
      );
    }
    const [bot] = await withTenant(deps.db, key.tenantId, (tx) =>
      tx
        .select({ name: bots.name, appearance: bots.appearance })
        .from(bots)
        .where(eq(bots.id, key.botId)),
    );
    const accent = accentOf(bot?.appearance);
    sendPage(
      res,
      {
        frameAncestors,
        title: bot?.name ? `Chat with ${bot.name}` : 'Chat',
        head: `<style nonce="${nonce}">html,body{margin:0;height:100%;background:#fff}#replyo{height:100%}</style>`,
        body:
          `<div id="replyo" data-nonce="${nonce}"${accent ? ` data-accent="${accent}"` : ''}></div>` +
          '<script src="/v1/assets/frame.js" defer></script>',
      },
      nonce,
    );
  });

  router.get('/c/:handle', async (req, res) => {
    const nonce = randomBytes(16).toString('base64');
    const handle = String(req.params.handle);
    const found = await resolveBotHandle(deps.pool, handle);
    if (!found || found.status !== 'live' || !assets) {
      return sendPage(
        res,
        {
          status: 404,
          frameAncestors: "'none'",
          title: 'Chat not found',
          body: '<p>This chat link doesn’t exist.</p>',
        },
        nonce,
      );
    }
    const [bot] = await withTenant(deps.db, found.tenantId, (tx) =>
      tx
        .select({ name: bots.name, appearance: bots.appearance })
        .from(bots)
        .where(eq(bots.id, found.botId)),
    );
    const accent = accentOf(bot?.appearance);
    const name = bot?.name ?? handle;
    sendPage(
      res,
      {
        frameAncestors: "'none'",
        title: `${name} — chat`,
        head:
          `<meta name="description" content="${escapeHtml(`Chat with ${name}`)}">` +
          `<style nonce="${nonce}">html,body{margin:0;height:100%;background:#eef0f4}` +
          '.page{display:flex;gap:32px;align-items:center;justify-content:center;height:100vh;height:100dvh;padding:24px;box-sizing:border-box;font-family:system-ui,sans-serif}' +
          '.chat{width:min(460px,100%);height:min(760px,100%);border-radius:18px;overflow:hidden;background:#fff;box-shadow:0 20px 60px rgba(15,15,30,.15)}' +
          '.qr{display:flex;flex-direction:column;align-items:center;gap:12px;color:#5f5f6b;font-size:14px}' +
          '.qr img{background:#fff;border-radius:12px;padding:8px}' +
          '@media (max-width:720px){.page{padding:0}.chat{width:100%;height:100%;border-radius:0;box-shadow:none}.qr{display:none}}' +
          '</style>',
        body:
          `<div id="replyo" data-handle="${escapeHtml(handle)}" data-nonce="${nonce}"${accent ? ` data-accent="${accent}"` : ''}></div>` +
          '<script src="/v1/assets/link.js" defer></script>',
      },
      nonce,
    );
  });

  router.get('/c/:handle/qr.svg', async (req, res) => {
    const handle = String(req.params.handle);
    const found = await resolveBotHandle(deps.pool, handle);
    if (!found || found.status !== 'live') return res.status(404).end();
    // An SVG can carry scripts: this one can't run any, whatever opens it.
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res
      .type('image/svg+xml')
      .send(renderSVG(`${deps.publicOrigin}/c/${handle}`, { ecc: 'M', border: 2 }));
  });

  return router;
}
