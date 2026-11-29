import type { Server as HttpServer } from 'node:http';
import { SESSION_LIMITS, type AuthService } from '@replyo/auth';
import { roleIn } from '@replyo/core';
import type { Db } from '@replyo/db';
import type { Logger } from '@replyo/observability';
import type { PrivacyQueue, Queues } from '@replyo/queue';
import { createAdapter } from '@socket.io/redis-adapter';
import { Job, QueueEvents, type Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { Server } from 'socket.io';
import type { LiveEventName, LiveEvents } from './context.js';

/**
 * Live updates for the dashboard (D-020, ARCHITECTURE §10). Events are hints — "this changed,
 * fetch it again" — carrying IDs only; the REST API is the truth, and after any reconnect the
 * browser simply refetches (EC-G09).
 *
 * - Who: the WebSocket handshake carries the session cookie and must come from the dashboard's
 *   origin (T-12, EC-I07). The server puts each socket in its rooms — the session's account,
 *   the user, the session — and a client can't join any room itself (EC-I06).
 * - What happened in the api (content added, a bot changed) is broadcast through the Redis
 *   adapter, so every api instance's browsers hear it.
 * - What happened in the worker (a source read, a message in or out) comes from the job
 *   queues' own event stream (BullMQ QueueEvents): the worker needs no socket code at all (D-073).
 *   Every api instance reads that stream, so each tells only its own sockets.
 */

const ROOMS = {
  account: (tenantId: string) => `tenant:${tenantId}`,
  user: (userId: string) => `user:${userId}`,
  session: (sessionId: string) => `session:${sessionId}`,
  member: (tenantId: string, userId: string) => `member:${tenantId}:${userId}`,
};

interface SocketData {
  userId: string;
  tenantId: string;
  sessionId: string;
}

/** Which worker queues mean what on screen. The job's data says which account. */
const QUEUE_EVENTS: {
  queue: 'ingest' | 'events' | 'ai' | 'outbound' | 'privacy';
  events: LiveEventName[];
}[] = [
  { queue: 'ingest', events: ['source.updated'] },
  { queue: 'events', events: ['conversation.updated'] },
  // An AI turn may also have held, booked, moved or cancelled a booking (docs/BOOKINGS.md §6).
  { queue: 'ai', events: ['conversation.updated', 'booking.updated'] },
  { queue: 'outbound', events: ['message.updated'] },
  // An erasure removes a conversation from every list, and a person's name from their bookings.
  { queue: 'privacy', events: ['conversation.updated', 'booking.updated'] },
];

export interface LiveOptions {
  auth: AuthService;
  db: Db;
  redis: Redis;
  /** Socket.IO's Redis channels live under this prefix (DASHBOARD_REDIS_PREFIX). */
  prefix: string;
  queues: Pick<Queues, 'prefix' | 'ingest' | 'events' | 'ai' | 'outbound'> & {
    privacy: PrivacyQueue;
  };
  allowedOrigins: ReadonlySet<string>;
  logger: Logger;
  /** How often an open socket re-checks its session (tests make it short). */
  recheckMs?: number;
}

export function createLive(options: LiveOptions) {
  const { auth, db, logger } = options;
  let io: Server | undefined;
  const closers: (() => Promise<unknown>)[] = [];

  const events: LiveEvents = {
    toAccount(tenantId, event, data) {
      io?.to(ROOMS.account(tenantId)).emit(event, { ...data, at: new Date().toISOString() });
    },
    disconnect(room) {
      const name =
        'session' in room
          ? ROOMS.session(room.session)
          : 'user' in room
            ? ROOMS.user(room.user)
            : ROOMS.member(...room.member);
      io?.in(name).disconnectSockets(true);
    },
  };

  function headersOf(raw: Record<string, string | string[] | undefined>): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
      else headers.set(key, value);
    }
    return headers;
  }

  /** The session behind a handshake, if it may still see this account. */
  async function check(headers: Headers): Promise<SocketData | undefined> {
    const { found } = await auth.getSession(headers);
    if (!found) return undefined;
    if (Date.now() - found.session.createdAt.getTime() > SESSION_LIMITS.maxAgeMs) return undefined;
    const tenantId = found.session.activeTenantId;
    if (!tenantId || !(await roleIn(db, tenantId, found.user.id))) return undefined;
    return { userId: found.user.id, tenantId, sessionId: found.session.id };
  }

  function bridgeQueues(server: Server) {
    for (const { queue: name, events: hints } of QUEUE_EVENTS) {
      const queue = options.queues[name] as Queue<{ tenantId?: string }>;
      // QueueEvents blocks on Redis, so it gets its own connection.
      const connection = options.redis.duplicate({
        maxRetriesPerRequest: null,
        enableOfflineQueue: true,
      });
      connection.on('error', (err) => logger.debug({ err }, 'queue events connection error'));
      const queueEvents = new QueueEvents(name, { connection, prefix: options.queues.prefix });
      queueEvents.on('error', (err) => logger.debug({ err, queue: name }, 'queue events error'));
      const relay = ({ jobId }: { jobId: string }) => {
        Job.fromId<{ tenantId?: string }>(queue, jobId)
          .then((job) => {
            const tenantId = job?.data.tenantId;
            if (typeof tenantId !== 'string') return;
            // IDs only: the job's own ID names the source, message or conversation.
            for (const event of hints) {
              server.local
                .to(ROOMS.account(tenantId))
                .emit(event, { job: jobId, at: new Date().toISOString() });
            }
          })
          .catch((err: unknown) =>
            logger.debug({ err, queue: name }, 'could not relay a queue event'),
          );
      };
      queueEvents.on('active', relay);
      queueEvents.on('completed', relay);
      queueEvents.on('failed', relay);
      closers.push(async () => {
        await queueEvents.close();
        connection.disconnect();
      });
    }
  }

  return {
    events,

    /** Starts Socket.IO on the api's HTTP server (WebSocket only: no sticky sessions needed). */
    attach(httpServer: HttpServer) {
      const pub = options.redis.duplicate({ maxRetriesPerRequest: null, enableOfflineQueue: true });
      const sub = pub.duplicate();
      for (const client of [pub, sub]) {
        client.on('error', (err) => logger.debug({ err }, 'socket.io redis error'));
      }
      const server = new Server<
        Record<string, never>,
        Record<string, never>,
        Record<string, never>,
        SocketData
      >(httpServer, {
        path: '/socket.io',
        transports: ['websocket'],
        serveClient: false,
        // Cross-site WebSocket hijacking: only the dashboard's own pages may connect (EC-I07).
        allowRequest: (req, callback) => {
          const origin = req.headers.origin;
          callback(null, typeof origin === 'string' && options.allowedOrigins.has(origin));
        },
      });
      server.adapter(createAdapter(pub, sub, { key: `${options.prefix}:socket.io` }));

      server.use((socket, next) => {
        check(headersOf(socket.request.headers))
          .then((data) => {
            if (!data) return next(new Error('signed_out'));
            socket.data = data;
            next();
          })
          .catch((err: unknown) => {
            logger.warn({ err }, 'socket handshake failed');
            next(new Error('unavailable'));
          });
      });

      server.on('connection', (socket) => {
        const { tenantId, userId, sessionId } = socket.data;
        // The server picks the rooms; nothing a client sends can change them (EC-I06).
        void socket.join([
          ROOMS.account(tenantId),
          ROOMS.user(userId),
          ROOMS.session(sessionId),
          ROOMS.member(tenantId, userId),
        ]);
        const headers = headersOf(socket.request.headers);
        const timer = setInterval(
          () => {
            check(headers)
              .then((data) => {
                if (!data || data.tenantId !== tenantId) socket.disconnect(true);
              })
              .catch(() => undefined);
          },
          options.recheckMs ?? 5 * 60_000,
        );
        timer.unref();
        socket.on('disconnect', () => clearInterval(timer));
      });

      bridgeQueues(server);
      io = server;
      closers.push(() => {
        server.local.disconnectSockets(true);
        server.engine.close();
        pub.disconnect();
        sub.disconnect();
        return Promise.resolve();
      });
    },

    async close() {
      for (const close of closers.splice(0).reverse()) {
        await close().catch((err: unknown) => logger.warn({ err }, 'closing live updates failed'));
      }
      io = undefined;
    },
  };
}
