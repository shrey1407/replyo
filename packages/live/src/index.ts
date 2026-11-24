import { web } from '@replyo/channels';
import { withTimeout } from '@replyo/shared';
import type { Redis } from 'ioredis';

/**
 * Live events for web chats (ARCHITECTURE §18.10, D-064), over Redis.
 *
 * - Each conversation has a **stream** (XADD): every event gets an ID that only grows, so a
 *   dropped connection resumes from `Last-Event-ID` exactly where it stopped. The stream keeps
 *   the last 500 events for a day.
 * - A **poke** on a pub/sub channel wakes the API's open connections for that conversation; they
 *   then read the stream from where they are. A lost poke delays an event; it never loses one.
 * - Entries hold IDs only, never text: the API reads the message from PostgreSQL before sending
 *   it, so nothing personal sits in Redis (ARCHITECTURE §3), and Redis stays disposable (D-004):
 *   if the stream is gone, clients are told to reload the history from PostgreSQL.
 */

export type LiveEvent = web.WebLiveEvent;
export type LiveTarget = web.WebLiveTarget;

/** One stream entry, with its ID (the SSE event ID). */
export interface LiveEntry {
  id: string;
  event: LiveEvent;
}

export interface LiveOptions {
  /** Redis key prefix; tests use their own. */
  prefix?: string;
  /** How many events a stream keeps (approximately). */
  maxLength?: number;
  /** How long an idle conversation's stream is kept. */
  ttlMs?: number;
  /** A publish that takes longer fails, so the send job retries instead of hanging. */
  timeoutMs?: number;
}

const DEFAULTS = { prefix: 'replyo', maxLength: 500, ttlMs: 24 * 3_600_000, timeoutMs: 3_000 };

/** Stream IDs look like `<milliseconds>-<sequence>`. */
export const LIVE_EVENT_ID = /^\d{1,15}-\d{1,10}$/;

export function liveKeys(target: LiveTarget, prefix = DEFAULTS.prefix) {
  const base = `${prefix}:t:${target.tenantId}:web:${target.conversationId}`;
  return { stream: `${base}:events`, poke: `${base}:poke` };
}

/** Compares two stream IDs: negative if a is older. */
export function compareEventIds(a: string, b: string): number {
  const [aMs = 0, aSeq = 0] = a.split('-').map(Number);
  const [bMs = 0, bSeq = 0] = b.split('-').map(Number);
  return aMs - bMs || aSeq - bSeq;
}

function encode(event: LiveEvent): string[] {
  return event.type === 'message'
    ? ['t', 'message', 'm', event.messageId]
    : ['t', 'typing', 'y', event.typing ? '1' : '0'];
}

function decode(fields: string[]): LiveEvent | undefined {
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) map.set(fields[i]!, fields[i + 1]!);
  if (map.get('t') === 'message' && map.get('m')) {
    return { type: 'message', messageId: map.get('m')! };
  }
  if (map.get('t') === 'typing') return { type: 'typing', typing: map.get('y') === '1' };
  return undefined;
}

/** The worker side: appends events (implements the core's WebLivePublisher). */
export function createLivePublisher(redis: Redis, options: LiveOptions = {}): web.WebLivePublisher {
  const { prefix, maxLength, ttlMs, timeoutMs } = { ...DEFAULTS, ...options };
  return {
    async publish(target, event) {
      const keys = liveKeys(target, prefix);
      let results: [Error | null, unknown][] | null;
      try {
        results = await withTimeout(
          redis
            .multi()
            .xadd(keys.stream, 'MAXLEN', '~', String(maxLength), '*', ...encode(event))
            .pexpire(keys.stream, ttlMs)
            .publish(keys.poke, '1')
            .exec(),
          timeoutMs,
          'live event',
        );
      } catch (err) {
        throw new web.WebDeliveryError(
          (err as Error).name === 'TimeoutError' ? 'timeout' : 'unavailable',
        );
      }
      const [added] = results ?? [];
      if (!added || added[0] || typeof added[1] !== 'string') {
        throw new web.WebDeliveryError('unavailable');
      }
      return added[1];
    },
  };
}

/** The API side: reads a conversation's stream. */
export interface LiveReader {
  /** Events after `afterId` (exclusive), oldest first. */
  after(target: LiveTarget, afterId: string, count?: number): Promise<LiveEntry[]>;
  /** The newest event's ID, or undefined when the stream is empty or gone. */
  lastId(target: LiveTarget): Promise<string | undefined>;
  /** The oldest event still kept, or undefined. */
  firstId(target: LiveTarget): Promise<string | undefined>;
}

export function createLiveReader(
  redis: Redis,
  options: Pick<LiveOptions, 'prefix'> = {},
): LiveReader {
  const prefix = options.prefix ?? DEFAULTS.prefix;
  const toEntries = (rows: [string, string[]][]) =>
    rows.flatMap(([id, fields]) => {
      const event = decode(fields);
      return event ? [{ id, event }] : [];
    });
  return {
    async after(target, afterId, count = 100) {
      const rows = await redis.xrange(
        liveKeys(target, prefix).stream,
        `(${afterId}`,
        '+',
        'COUNT',
        count,
      );
      return toEntries(rows);
    },
    async lastId(target) {
      const [row] = await redis.xrevrange(liveKeys(target, prefix).stream, '+', '-', 'COUNT', 1);
      return row?.[0];
    },
    async firstId(target) {
      const [row] = await redis.xrange(liveKeys(target, prefix).stream, '-', '+', 'COUNT', 1);
      return row?.[0];
    },
  };
}

/**
 * The API side: one Redis connection in subscriber mode per process, shared by every open
 * connection. Subscribes to a conversation's pokes while someone listens.
 */
export interface LiveSubscriber {
  listen(target: LiveTarget, onPoke: () => void): () => void;
  close(): Promise<void>;
}

export function createLiveSubscriber(
  connection: Redis,
  options: Pick<LiveOptions, 'prefix'> & { onError?: (err: unknown) => void } = {},
): LiveSubscriber {
  const prefix = options.prefix ?? DEFAULTS.prefix;
  const listeners = new Map<string, Set<() => void>>();
  connection.on('message', (channel: string) => {
    for (const listener of listeners.get(channel) ?? []) listener();
  });
  return {
    listen(target, onPoke) {
      const channel = liveKeys(target, prefix).poke;
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
        connection.subscribe(channel).catch((err: unknown) => options.onError?.(err));
      }
      set.add(onPoke);
      return () => {
        const current = listeners.get(channel);
        if (!current) return;
        current.delete(onPoke);
        if (current.size === 0) {
          listeners.delete(channel);
          connection.unsubscribe(channel).catch((err: unknown) => options.onError?.(err));
        }
      };
    },
    async close() {
      listeners.clear();
      await connection.quit().catch(() => undefined);
    },
  };
}
