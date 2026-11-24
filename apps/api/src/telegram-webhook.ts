import { recordTelegramUpdate } from '@replyo/core';
import { digestsEqual, sha256 } from '@replyo/crypto';
import type { Db } from '@replyo/db';
import type { Logger } from '@replyo/observability';
import express, { Router, type RequestHandler } from 'express';
import type pg from 'pg';

/**
 * POST /webhooks/telegram/:key (ARCHITECTURE §18.3, D-033).
 *
 * 1. The random URL key finds the business and channel, through a narrow lookup.
 * 2. The secret Telegram sends back in X-Telegram-Bot-Api-Secret-Token is hashed and
 *    compared in constant time. Unknown key, missing or wrong secret: the same bare 401.
 * 3. Only then is the body parsed, saved (save first, D-003) and queued — and Telegram
 *    gets its 200.
 */

const WEBHOOK_KEY = /^[A-Za-z0-9_-]{22,64}$/;

interface Route {
  tenant_id: string;
  channel_id: string;
  channel_status: string;
  secret_hash: Buffer | null;
  prev_secret_hash: Buffer | null;
  prev_secret_valid_until: Date | null;
}

interface TelegramRoute {
  tenantId: string;
  channelId: string;
}

export interface TelegramWebhookDependencies {
  pool: pg.Pool;
  db: Db;
  enqueueEvent: (job: { tenantId: string; eventId: string }) => Promise<unknown>;
  logger: Logger;
}

export function telegramWebhookRouter({
  pool,
  db,
  enqueueEvent,
  logger,
}: TelegramWebhookDependencies): Router {
  const router = Router();
  // Who an authenticated request belongs to, handed from `authenticate` to `receive`.
  const routes = new WeakMap<object, TelegramRoute>();

  const authenticate: RequestHandler = async (req, res, next) => {
    const reject = (reason: string) => {
      (res.locals.log ?? logger).warn({ reason }, 'telegram webhook rejected');
      res.status(401).end();
    };
    const key = String(req.params.key);
    const secret = req.get('x-telegram-bot-api-secret-token');
    if (!WEBHOOK_KEY.test(key) || !secret || secret.length > 256) {
      reject('malformed key or missing secret');
      return;
    }
    const { rows } = await pool.query<Route>('SELECT * FROM resolve_telegram_webhook($1)', [key]);
    const route = rows[0];
    if (!route) {
      reject('unknown webhook key');
      return;
    }
    const presented = sha256(secret);
    const current = route.secret_hash !== null && digestsEqual(presented, route.secret_hash);
    const previous =
      route.prev_secret_hash !== null &&
      route.prev_secret_valid_until !== null &&
      route.prev_secret_valid_until.getTime() > Date.now() &&
      digestsEqual(presented, route.prev_secret_hash);
    if (!current && !previous) {
      reject('wrong secret');
      return;
    }
    if (route.channel_status === 'disconnected') {
      // Genuine, but for a bot that left: accept and drop, so Telegram stops retrying (EC-N04).
      res.status(200).json({});
      return;
    }
    routes.set(res, { tenantId: route.tenant_id, channelId: route.channel_id });
    next();
  };

  const receive: RequestHandler = async (req, res) => {
    const route = routes.get(res);
    if (!route) throw new Error('telegram webhook reached receive without authentication');
    const { tenantId, channelId } = route;
    const log = res.locals.log ?? logger;
    const result = await recordTelegramUpdate(db, { tenantId, channelId, update: req.body });
    if (result.status === 'malformed') {
      // Retrying can't fix it, so acknowledge and keep a trace.
      log.warn({ tenant_id: tenantId, channel_id: channelId }, 'malformed telegram update dropped');
      res.status(200).json({});
      return;
    }
    if (result.needsProcessing) {
      try {
        await enqueueEvent({ tenantId, eventId: result.eventId });
      } catch (err) {
        // Saved is what matters: the reconciler queues it once Redis is back (D-003, EC-A08).
        log.warn({ err, event_id: result.eventId }, 'event saved but not queued');
      }
    }
    log.debug({ event_id: result.eventId, status: result.status }, 'telegram update received');
    res.status(200).json({});
  };

  // Authenticate first: unauthenticated bodies are never parsed.
  router.post(
    '/webhooks/telegram/:key',
    authenticate,
    express.json({ limit: '1mb', type: () => true }),
    receive,
  );
  return router;
}
