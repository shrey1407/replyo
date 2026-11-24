import type { Logger } from '@replyo/observability';
import express, { type Express } from 'express';
import { FakeTelegram, telegramFakeRouter } from './telegram-fake.js';

/**
 * Fake WhatsApp Cloud API and fake Telegram Bot API, for local development and CI
 * (D-034: CI can't talk to real Telegram). Telegram is faked from Phase 1, milestone 1;
 * WhatsApp and the chat simulator arrive in milestone 3.
 */

const PLACEHOLDER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Replyo mock channels</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;line-height:1.5">
<h1>Replyo mock channels</h1>
<p>Fake Telegram Bot API at <code>/telegram</code>; fake WhatsApp in milestone 3.</p>
<p>Play the customer: <code>POST /_control/telegram/&lt;bot id&gt;/updates</code>.
See what the bot sent: <code>GET /_control/telegram/&lt;bot id&gt;/calls</code>.</p>
</body></html>`;

export function createMockChannelsApp(
  logger: Logger,
  fakeTelegram: FakeTelegram = new FakeTelegram(logger),
): Express {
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

  app.use(telegramFakeRouter(fakeTelegram));

  // Fake Graph API (WhatsApp): milestone 3.
  app.all('/meta/*path', (_req, res) => {
    res
      .status(501)
      .json({ error: { message: 'The fake Graph API arrives in milestone 3', code: 501 } });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  return app;
}

export { FakeTelegram } from './telegram-fake.js';
