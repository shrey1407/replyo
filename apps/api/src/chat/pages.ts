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

const FONT =
  'font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans","Noto Sans Devanagari",sans-serif';
const CARD =
  'background:#fff;border:1px solid rgba(15,15,30,.08);box-shadow:0 1px 2px rgba(15,15,30,.05),0 24px 60px -24px rgba(15,15,30,.3)';

/**
 * The link page's look, mobile first. On a phone the chat is the whole page (its own header
 * names the bot, so the page's heading is there only for screen readers). On a computer the
 * chat sits in a frame on a soft background tinted with the bot's colour, under its name, with
 * a QR code card beside it on wide screens to carry on by phone. `--accent` is set per page.
 */
const LINK_PAGE_CSS =
  `html,body{margin:0;height:100%}body{${FONT};color:#18181b;background:#fff;-webkit-font-smoothing:antialiased}` +
  '.intro{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}' +
  '#replyo{height:100%}.chat{height:100%}.qr{display:none}' +
  '.page{height:100vh;height:100dvh;box-sizing:border-box;padding-bottom:env(safe-area-inset-bottom)}' +
  '@media (min-width:721px){' +
  'html,body{height:auto}' +
  'body{box-sizing:border-box;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;padding:28px 24px;background:#f3f4f7;' +
  'background:radial-gradient(900px 480px at 50% -160px,color-mix(in srgb,var(--accent) 22%,transparent),transparent),#f3f4f7}' +
  '.intro{position:static;width:min(440px,100%);height:auto;margin:0 auto 20px;overflow:visible;clip:auto;white-space:normal;display:flex;align-items:center;gap:14px}' +
  '.mark{flex:none;width:44px;height:44px;border-radius:14px;display:grid;place-items:center;background:var(--accent);color:#fff;font-size:19px;font-weight:700;box-shadow:0 6px 16px -6px var(--accent)}' +
  '.intro h1{margin:0;font-size:20px;line-height:1.25;font-weight:650;letter-spacing:-.02em;overflow-wrap:anywhere}' +
  '.intro p{margin:2px 0 0;color:#52525b;font-size:14.5px;line-height:1.4}' +
  '#replyo{flex:1;display:flex;height:auto}' +
  '.page{flex:1;display:flex;align-items:center;justify-content:center;gap:28px;height:auto;padding:0}' +
  `.chat{flex:none;width:min(440px,100%);height:min(700px,calc(100vh - 150px));height:min(700px,calc(100dvh - 150px));min-height:440px;border-radius:20px;overflow:hidden;${CARD}}` +
  '}' +
  '@media (min-width:960px){' +
  '.intro{width:min(692px,100%)}' +
  `.qr{display:flex;flex-direction:column;align-items:center;gap:12px;width:224px;box-sizing:border-box;padding:20px 18px 18px;border-radius:18px;${CARD};color:#52525b;font-size:13.5px;line-height:1.4;text-align:center}` +
  '.qr img{display:block;width:176px;height:176px}.qr p{margin:0}' +
  '}';

/** A link that leads nowhere: a small card saying so. */
const MISSING_PAGE_CSS =
  `html,body{margin:0;height:100%}body{${FONT};color:#18181b;background:#f3f4f7;display:grid;place-items:center;padding:24px;box-sizing:border-box}` +
  `main{max-width:340px;padding:28px;border-radius:18px;text-align:center;${CARD}}` +
  'h1{margin:0 0 6px;font-size:19px;letter-spacing:-.01em}p{margin:0;color:#52525b;line-height:1.5}p+p{margin-top:6px;font-size:14px}';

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
    // A paused or draft bot, or an account that is suspended or closing (D-108: its keys all
    // read 'paused'), draws no bubble at all (EC-I110, EC-Q07).
    if (key.botStatus !== 'live') {
      return res
        .status(403)
        .json({ error: 'bot_unavailable', message: "This chat isn't available right now." });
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
    if (key.botStatus !== 'live') {
      return sendPage(
        res,
        {
          status: 403,
          frameAncestors,
          title: 'Not available',
          body: '<p>This chat isn’t available right now.</p>',
        },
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
    // A real bot that isn't answering now (paused, a draft, its account suspended or closing)
    // says so, instead of pretending the link is wrong (EC-Q07).
    if (found && found.status !== 'live' && assets) {
      return sendPage(
        res,
        {
          status: 503,
          frameAncestors: "'none'",
          title: 'Chat not available',
          head: `<style nonce="${nonce}">${MISSING_PAGE_CSS}</style>`,
          body:
            '<main><h1>This chat isn’t available right now</h1>' +
            '<p>It’s paused for the moment. Please try again later.</p></main>',
        },
        nonce,
      );
    }
    if (!found || !assets) {
      return sendPage(
        res,
        {
          status: 404,
          frameAncestors: "'none'",
          title: 'Chat not found',
          head: `<style nonce="${nonce}">${MISSING_PAGE_CSS}</style>`,
          body:
            '<main><h1>Chat not found</h1><p>This chat link doesn’t exist.</p>' +
            '<p>Check the address, or ask for a new link.</p></main>',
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
    const initial = (Array.from(name.trim())[0] ?? '•').toUpperCase();
    sendPage(
      res,
      {
        frameAncestors: "'none'",
        title: `${name} — chat`,
        head:
          `<meta name="description" content="${escapeHtml(`Chat with ${name}`)}">` +
          // The accent passed ACCENT's test: a # and hex digits only.
          `<style nonce="${nonce}">:root{--accent:${accent ?? '#4f46e5'}}${LINK_PAGE_CSS}</style>`,
        body:
          `<header class="intro"><span class="mark" aria-hidden="true">${escapeHtml(initial)}</span>` +
          `<div><h1>${escapeHtml(name)}</h1><p>Ask a question and get an answer straight away, any time.</p></div></header>` +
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
