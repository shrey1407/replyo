import type { Logger } from '@replyo/observability';
import express, { type Express } from 'express';

/**
 * Fake WhatsApp Cloud API and fake Telegram Bot API, for local development and CI
 * (D-034: CI can't talk to real Telegram). Phase 0 is the skeleton plus Telegram's
 * `getMe`; Phase 1 adds sending, webhooks and the chat simulator.
 */

const BOT_PATH_SEGMENT = /^bot(\d{5,16}):[A-Za-z0-9_-]{30,64}$/;

const PLACEHOLDER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Replyo mock channels</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;line-height:1.5">
<h1>Replyo mock channels</h1>
<p>Fake WhatsApp and Telegram APIs for development and tests.</p>
<p>The chat simulator — where you play the customer — arrives in Phase 1.</p>
</body></html>`;

export function createMockChannelsApp(logger: Logger): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.on('finish', () => {
      // Route pattern only: these URLs carry (fake) bot tokens.
      const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
      logger.debug({ method: req.method, route, status: res.statusCode }, 'request');
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/', (_req, res) => {
    res.type('html').send(PLACEHOLDER_PAGE);
  });

  // Fake Telegram Bot API: <base>/telegram/bot<token>/<method>, same shapes as the real one.
  app.all('/telegram/:botSegment/:method', (req, res) => {
    const match = BOT_PATH_SEGMENT.exec(req.params.botSegment);
    if (!match) {
      res.status(401).json({ ok: false, error_code: 401, description: 'Unauthorized' });
      return;
    }
    const botId = Number(match[1]);
    if (req.params.method === 'getMe') {
      res.json({
        ok: true,
        result: {
          id: botId,
          is_bot: true,
          first_name: 'Mock Bot',
          username: `mock_${botId}_bot`,
          can_join_groups: false,
          can_read_all_group_messages: false,
          supports_inline_queries: false,
        },
      });
      return;
    }
    res.status(501).json({
      ok: false,
      error_code: 501,
      description: `${req.params.method} is not faked yet (Phase 1)`,
    });
  });

  // Fake Graph API (WhatsApp): Phase 1.
  app.all('/meta/*path', (_req, res) => {
    res
      .status(501)
      .json({ error: { message: 'The fake Graph API arrives in Phase 1', code: 501 } });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  return app;
}
