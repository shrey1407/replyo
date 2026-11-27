import type { ApiConfig } from '@replyo/config';
import { createLocalKeyring, parseKeyring } from '@replyo/crypto';
import { createDb } from '@replyo/db';
import { createLiveReader, createLiveSubscriber } from '@replyo/live';
import type { Logger } from '@replyo/observability';
import { createWorkerConnection, enqueueEvent, type Queues } from '@replyo/queue';
import type { Shutdown } from '@replyo/shared';
import type { Router } from 'express';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { createLiveStreams } from './events.js';
import { createRateLimiter } from './limits.js';
import { webPagesRouter } from './pages.js';
import { chatRouter } from './router.js';
import { createTurnstileVerifier } from './turnstile.js';

/**
 * Everything the web chat adds to the api (Phase 3), wired in one place, so the api's entry
 * point only mounts it: the public chat API under /v1 and the web pages (the bubble's loader
 * and iframe page under /v1, the link pages under /c).
 *
 *   const web = webChat({ config, pool, redis, queues, logger, shutdown });
 *   createApp({ routers: [...web.routers] });
 *   shutdown.register({ name: 'live streams', close: web.endStreams }); // after the HTTP server's
 */
export function webChat(options: {
  config: ApiConfig;
  pool: pg.Pool;
  /** The api's producer connection: limits and reading live events. */
  redis: Redis;
  queues: Pick<Queues, 'events'>;
  logger: Logger;
  shutdown: Shutdown;
}): { routers: Router[]; endStreams: () => void } {
  const { config, pool, redis, queues, logger, shutdown } = options;
  const db = createDb(pool);
  const publicOrigin = new URL(config.APP_BASE_URL).origin;

  // Live events (D-064): one subscriber connection per process, shared by every open stream.
  const connection = createWorkerConnection(config.REDIS_URL);
  connection.on('error', (err) => logger.warn({ err }, 'redis subscriber error'));
  const subscriber = createLiveSubscriber(connection, {
    onError: (err) => logger.warn({ err }, 'live subscribe failed'),
  });
  shutdown.register({ name: 'live subscriber', close: () => subscriber.close() });
  const streams = createLiveStreams();

  return {
    routers: [
      chatRouter({
        pool,
        db,
        keyring: createLocalKeyring(parseKeyring(config.ENCRYPTION_KEYS)),
        limiter: createRateLimiter(redis, (err) => logger.warn({ err }, 'rate limit check failed')),
        live: { reader: createLiveReader(redis), subscriber },
        streams,
        enqueueEvent: (job) => enqueueEvent(queues, job),
        verifyTurnstile: createTurnstileVerifier({ secretKey: config.TURNSTILE_SECRET_KEY }),
        logger,
        settings: {
          publicOrigin,
          privacyUrl: config.PRIVACY_POLICY_URL,
          turnstileSiteKey: config.TURNSTILE_SITE_KEY,
          pepper: config.IDENTITY_HASH_PEPPER,
          trustProxyHops: config.TRUST_PROXY_HOPS,
        },
      }),
      // The script-tag bubble's loader and iframe page, and the shareable link pages (D-068).
      webPagesRouter({ pool, db, logger, publicOrigin }),
    ],
    // Open event streams (and servers' `wait` calls) don't finish by themselves: they must end
    // before the server can close, and new ones are refused from then on. Clients reconnect (to
    // another instance) and resume from Last-Event-ID.
    endStreams: () => streams.endAll(),
  };
}
