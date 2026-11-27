import { webChat } from '@replyo/core';
import type { Db } from '@replyo/db';
import {
  compareEventIds,
  LIVE_EVENT_ID,
  type LiveReader,
  type LiveSubscriber,
  type LiveTarget,
} from '@replyo/live';
import type { Logger } from '@replyo/observability';
import type { Request, Response } from 'express';
import { fail, tooMany } from './http.js';

/**
 * GET /v1/events — Server-Sent Events for one conversation (ARCHITECTURE §18.10, D-064).
 *
 *   event: message   a message the visitor may see: theirs (from any tab) or a reply
 *   event: typing    {"typing": true | false}
 *   event: ready     where the stream starts ({"lastEventId": …}); not a resume point itself
 *   event: reset     the client's position is gone (Redis lost or trimmed it): reload the
 *                    history, then reconnect from its lastEventId
 *
 * Every message and typing event has an `id:`. After a dropped connection the client sends the
 * last one back (`Last-Event-ID`), and the stream resumes right after it: nothing missed, nothing
 * twice. The events are hints; PostgreSQL holds the truth (D-020), so `reset` is always safe —
 * and it is the answer for a client too far behind (MAX_REPLAY), which is cheaper to send one
 * page of history than hundreds of events.
 */

/** Who an open stream belongs to (its session, its visitor's address), and how many it may have. */
export interface StreamOwner {
  key: string;
  max: number;
}

export interface LiveStreams {
  /**
   * Registers something held open (an event stream, a server's `wait`); returns the function
   * that forgets it. Undefined — and nothing registered — when one of its owners already has as
   * many open as allowed, or when the server is shutting down.
   */
  add(end: () => void, owners?: readonly StreamOwner[]): (() => void) | undefined;
  /** Shutdown: ends everything open, and refuses anything new (clients reconnect elsewhere). */
  endAll(): void;
  readonly closing: boolean;
  readonly size: number;
}

/**
 * Open streams, counted in the process that holds them: the caps protect this process's sockets
 * and memory, and a count kept in memory can't outlive a crash (unlike one kept in Redis).
 */
export function createLiveStreams(): LiveStreams {
  const open = new Set<() => void>();
  const counts = new Map<string, number>();
  let closing = false;
  const count = (owners: readonly StreamOwner[], by: 1 | -1) => {
    for (const { key } of owners) {
      const next = (counts.get(key) ?? 0) + by;
      if (next > 0) counts.set(key, next);
      else counts.delete(key);
    }
  };
  return {
    add(end, owners = []) {
      if (closing || owners.some((o) => (counts.get(o.key) ?? 0) >= o.max)) return undefined;
      // Its own entry, so the same function added twice is still forgotten twice.
      const entry = () => end();
      open.add(entry);
      count(owners, 1);
      let forgotten = false;
      return () => {
        if (forgotten) return;
        forgotten = true;
        open.delete(entry);
        count(owners, -1);
      };
    },
    endAll() {
      closing = true;
      for (const end of [...open]) end();
      open.clear();
      counts.clear();
    },
    get closing() {
      return closing;
    },
    get size() {
      return open.size;
    },
  };
}

export interface EventStreamOptions {
  db: Db;
  reader: LiveReader;
  subscriber: LiveSubscriber;
  streams: LiveStreams;
  logger: Logger;
  /** A comment line, and a catch-up read in case a poke was lost. */
  heartbeatMs: number;
  /** Streams end after this long (or when the session does); clients reconnect and resume. */
  maxStreamMs: number;
  /** The session and the visitor's address: each may have only so many streams open. */
  owners?: readonly StreamOwner[];
  /**
   * Does the session still hold (not ended, its key not revoked)? Asked every few heartbeats:
   * the stream ends when it doesn't, instead of living on to its time limit.
   */
  stillValid?: () => Promise<boolean>;
}

const BATCH = 100;
/** A client further behind than this is told to reload the history instead (`reset`). */
export const MAX_REPLAY = 100;
/** The session is checked again every this many heartbeats (once a minute, at 15 s each). */
const RECHECK_EVERY = 4;

export async function streamEvents(
  req: Request,
  res: Response,
  session: webChat.WebSession,
  options: EventStreamOptions,
): Promise<void> {
  const { db, reader, subscriber, streams } = options;
  // The client may have left while its session and limits were checked; its 'close' has been
  // and gone, so nothing would ever end this stream. Then nothing is opened at all.
  if (res.destroyed || res.writableEnded) return;
  const log = res.locals.log ?? options.logger;
  const target: LiveTarget = { tenantId: session.tenantId, conversationId: session.conversationId };
  const lastEventId = req.get('last-event-id') ?? undefined;
  const resumeFrom = lastEventId && LIVE_EVENT_ID.test(lastEventId) ? lastEventId : undefined;

  let closed = false;
  const stops: (() => void)[] = [];
  function cleanup() {
    if (closed) return;
    closed = true;
    for (const stop of stops.splice(0)) stop();
  }
  function end() {
    cleanup();
    if (!res.writableEnded) res.end();
  }
  const forget = streams.add(end, options.owners);
  if (!forget) {
    if (streams.closing) {
      res.setHeader('Retry-After', '1');
      return fail(res, 503, 'unavailable', 'The chat service is restarting. Connect again.');
    }
    return tooMany(res, 5_000);
  }
  stops.push(forget);
  // Before anything waits: a client leaving at any moment from here on is noticed.
  res.once('close', cleanup);

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // Proxies such as nginx would otherwise hold events back in a buffer.
    'x-accel-buffering': 'no',
  });
  res.socket?.setNoDelay(true);
  res.write('retry: 3000\n\n');

  const send = (event: string, data: unknown, id?: string) => {
    if (closed) return;
    res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  /** The client reloads the history from PostgreSQL, then reconnects from where that ends. */
  const reset = () => {
    send('reset', {});
    end();
  };

  // Where to start: right after the client's last event, or (a new client) from now on.
  let cursor: string;
  try {
    if (resumeFrom && resumeFrom !== '0-0') {
      const first = await reader.firstId(target);
      // The stream no longer goes back that far.
      if (!first || compareEventIds(resumeFrom, first) < 0) return reset();
    }
    cursor = resumeFrom ?? (await reader.lastId(target)) ?? '0-0';
    // Far behind (or `0-0` on a long chat): one page of history beats replaying it all.
    if (resumeFrom && (await reader.after(target, cursor, MAX_REPLAY + 1)).length > MAX_REPLAY) {
      return reset();
    }
  } catch (err) {
    log.warn({ err }, 'live events unavailable');
    return reset();
  }
  if (closed) return;

  let draining = false;
  let again = false;
  const drain = async (): Promise<void> => {
    if (draining) {
      again = true;
      return;
    }
    draining = true;
    try {
      do {
        again = false;
        for (;;) {
          const entries = await reader.after(target, cursor, BATCH);
          if (closed) return;
          // IDs only in Redis: the messages themselves come from PostgreSQL, through RLS — one
          // read for the whole batch.
          const ids = entries.flatMap((e) =>
            e.event.type === 'message' ? [e.event.messageId] : [],
          );
          const found =
            ids.length > 0
              ? await webChat.webMessagesById(db, session.tenantId, session.conversationId, ids)
              : new Map<string, webChat.WebMessage>();
          for (const entry of entries) {
            if (closed) return;
            cursor = entry.id;
            if (entry.event.type === 'typing') {
              send('typing', { typing: entry.event.typing }, entry.id);
            } else {
              const message = found.get(entry.event.messageId);
              if (message) send('message', message, entry.id);
            }
          }
          if (entries.length < BATCH) break;
        }
      } while (again && !closed);
    } catch (err) {
      log.warn({ err }, 'live events read failed');
    } finally {
      draining = false;
    }
  };

  let checking = false;
  const recheck = async () => {
    if (checking || closed || !options.stillValid) return;
    checking = true;
    try {
      // A revoked key or session, or one that ran out: the client reconnects and is told.
      if (!(await options.stillValid())) end();
    } catch (err) {
      // Can't tell just now (the database is busy): keep streaming; the next check decides.
      log.warn({ err }, 'live events session check failed');
    } finally {
      checking = false;
    }
  };

  stops.push(subscriber.listen(target, () => void drain()));
  let beats = 0;
  const heartbeat = setInterval(() => {
    if (closed) return;
    res.write(': ping\n\n');
    void drain();
    beats += 1;
    if (beats % RECHECK_EVERY === 0) void recheck();
  }, options.heartbeatMs);
  heartbeat.unref();
  stops.push(() => clearInterval(heartbeat));
  const lifetime = Math.max(
    1_000,
    Math.min(options.maxStreamMs, session.expiresAt.getTime() - Date.now()),
  );
  const timeout = setTimeout(end, lifetime);
  timeout.unref();
  stops.push(() => clearTimeout(timeout));

  send('ready', { lastEventId: cursor });
  await drain();
}
