import { whatsapp } from '@replyo/channels';
import { recordWhatsAppEvent, whatsAppAppSecretContext } from '@replyo/core';
import { digestsEqual, sha256, type Keyring } from '@replyo/crypto';
import type { Db } from '@replyo/db';
import type { Logger } from '@replyo/observability';
import express, { Router, type RequestHandler } from 'express';
import type pg from 'pg';

/**
 * WhatsApp webhooks, bring-your-own style (ARCHITECTURE §2 Step 1, D-029): every business's
 * Meta app has its own URL, /webhooks/whatsapp/t/<key>.
 *
 * GET  — Meta's setup handshake: echo `hub.challenge` if `hub.verify_token` is this channel's.
 * POST — 1. the random key finds the channel (a narrow lookup, before any tenant context);
 *        2. HMAC-SHA256 of the raw bytes with this app's secret must match
 *           X-Hub-Signature-256, compared in constant time;
 *        3. only then is the body parsed, saved (save first, D-003) and queued.
 * Any failure gets the same bare 401; nothing unauthenticated is ever parsed.
 */

const WEBHOOK_KEY = /^[A-Za-z0-9_-]{22,64}$/;

interface Route {
  tenant_id: string;
  channel_id: string;
  channel_status: string;
  phone_number_id: string;
  app_secret_ciphertext: Buffer | null;
  verify_token_hash: Buffer | null;
}

export interface WhatsAppWebhookDependencies {
  pool: pg.Pool;
  db: Db;
  keyring: Keyring;
  enqueueEvent: (job: { tenantId: string; eventId: string }) => Promise<unknown>;
  logger: Logger;
}

export function whatsappWebhookRouter(deps: WhatsAppWebhookDependencies): Router {
  const { pool, db, keyring, enqueueEvent, logger } = deps;
  const router = Router();
  const routes = new WeakMap<object, Route>();

  const resolve = async (key: string): Promise<Route | undefined> => {
    if (!WEBHOOK_KEY.test(key)) return undefined;
    const { rows } = await pool.query<Route>('SELECT * FROM resolve_whatsapp_webhook($1)', [key]);
    return rows[0];
  };

  // Meta's handshake when the owner saves our URL in their app's webhook settings.
  router.get('/webhooks/whatsapp/t/:key', async (req, res) => {
    const route = await resolve(String(req.params.key));
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const ok =
      route?.verify_token_hash &&
      req.query['hub.mode'] === 'subscribe' &&
      typeof token === 'string' &&
      token.length <= 256 &&
      digestsEqual(sha256(token), route.verify_token_hash) &&
      typeof challenge === 'string' &&
      /^[A-Za-z0-9_-]{1,256}$/.test(challenge);
    if (!ok) {
      (res.locals.log ?? logger).warn({}, 'whatsapp webhook handshake rejected');
      res.status(403).end();
      return;
    }
    res.status(200).type('text/plain').send(challenge);
  });

  // The key is checked before the body is read, so random URLs cost almost nothing.
  const findRoute: RequestHandler = async (req, res, next) => {
    const route = await resolve(String(req.params.key));
    if (!route?.app_secret_ciphertext) {
      (res.locals.log ?? logger).warn(
        { reason: 'unknown webhook key' },
        'whatsapp webhook rejected',
      );
      res.status(401).end();
      return;
    }
    routes.set(res, route);
    next();
  };

  const receive: RequestHandler = async (req, res) => {
    const route = routes.get(res);
    if (!route) throw new Error('whatsapp webhook reached receive without a route');
    const log = res.locals.log ?? logger;
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const secret = keyring.open(
      route.app_secret_ciphertext!,
      whatsAppAppSecretContext(route.channel_id),
    );
    if (!whatsapp.verifyWhatsAppSignature(raw, req.get('x-hub-signature-256'), secret)) {
      log.warn({ reason: 'bad signature' }, 'whatsapp webhook rejected');
      res.status(401).end();
      return;
    }
    if (route.channel_status === 'disconnected') {
      // Genuine, but for a number that left: accept and drop, so Meta stops retrying.
      res.status(200).end();
      return;
    }
    const { tenant_id: tenantId, channel_id: channelId } = route;
    const result = await recordWhatsAppEvent(db, { tenantId, channelId, rawBody: raw });
    if (result.status === 'malformed') {
      // Genuine but unreadable: kept as failed for a look; retrying can't fix it.
      log.warn({ tenant_id: tenantId, channel_id: channelId }, 'malformed whatsapp webhook kept');
      res.status(200).end();
      return;
    }
    if (result.needsProcessing) {
      try {
        await enqueueEvent({ tenantId, eventId: result.eventId });
      } catch (err) {
        // Saved is what matters: the reconciler queues it once Redis is back (D-003).
        log.warn({ err, event_id: result.eventId }, 'event saved but not queued');
      }
    }
    res.status(200).end();
  };

  router.post(
    '/webhooks/whatsapp/t/:key',
    findRoute,
    // The signature covers the exact bytes, so the body stays raw. Meta's payloads can reach
    // 3 MB (checked 24 Nov 2026).
    express.raw({ type: () => true, limit: whatsapp.WHATSAPP_LIMITS.webhookMaxBodyBytes }),
    receive,
  );
  return router;
}
