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
 * twice. The events are hints; PostgreSQL holds the truth (D-020), so `reset` is always safe.
 */

export interface LiveStreams {
  /** Registers an open stream; returns the function that forgets it. */
  add(end: () => void): () => void;
  /** Shutdown: ends every open stream (clients reconnect to another instance). */
  endAll(): void;
  readonly size: number;
}

export function createLiveStreams(): LiveStreams {
  const open = new Set<() => void>();
  return {
    add(end) {
      open.add(end);
      return () => void open.delete(end);
    },
    endAll() {
      for (const end of [...open]) end();
      open.clear();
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
}

const BATCH = 100;

export async function streamEvents(
  req: Request,
  res: Response,
  session: webChat.WebSession,
  options: EventStreamOptions,
): Promise<void> {
  const { db, reader, subscriber, streams } = options;
  const log = res.locals.log ?? options.logger;
  const target: LiveTarget = { tenantId: session.tenantId, conversationId: session.conversationId };
  const lastEventId = req.get('last-event-id') ?? undefined;
  const resumeFrom = lastEventId && LIVE_EVENT_ID.test(lastEventId) ? lastEventId : undefined;

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // Proxies such as nginx would otherwise hold events back in a buffer.
    'x-accel-buffering': 'no',
  });
  res.socket?.setNoDelay(true);
  res.write('retry: 3000\n\n');

  let closed = false;
  const send = (event: string, data: unknown, id?: string) => {
    if (closed) return;
    res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Where to start: right after the client's last event, or (a new client) from now on.
  let cursor: string;
  try {
    if (resumeFrom && resumeFrom !== '0-0') {
      const first = await reader.firstId(target);
      if (!first || compareEventIds(resumeFrom, first) < 0) {
        // The stream no longer goes back that far: the client reloads from PostgreSQL.
        send('reset', {});
        res.end();
        return;
      }
      cursor = resumeFrom;
    } else {
      cursor = resumeFrom ?? (await reader.lastId(target)) ?? '0-0';
    }
  } catch (err) {
    log.warn({ err }, 'live events unavailable');
    send('reset', {});
    res.end();
    return;
  }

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
          for (const entry of entries) {
            if (closed) return;
            cursor = entry.id;
            if (entry.event.type === 'typing') {
              send('typing', { typing: entry.event.typing }, entry.id);
            } else {
              // IDs only in Redis: the message itself comes from PostgreSQL, through RLS.
              const message = await webChat.webMessageById(
                db,
                session.tenantId,
                session.conversationId,
                entry.event.messageId,
              );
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

  const stopListening = subscriber.listen(target, () => void drain());
  const heartbeat = setInterval(() => {
    if (closed) return;
    res.write(': ping\n\n');
    void drain();
  }, options.heartbeatMs);
  heartbeat.unref();
  const lifetime = Math.max(
    1_000,
    Math.min(options.maxStreamMs, session.expiresAt.getTime() - Date.now()),
  );
  const timeout = setTimeout(() => end(), lifetime);
  timeout.unref();

  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(timeout);
    stopListening();
    forget();
  }
  function end() {
    cleanup();
    res.end();
  }
  const forget = streams.add(end);
  req.on('close', cleanup);

  send('ready', { lastEventId: cursor });
  await drain();
}
