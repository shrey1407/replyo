import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';

/**
 * Queue names, job shapes, job IDs and retry policies (ARCHITECTURE §3, D-008).
 * Jobs carry IDs only — never message text or phone numbers — so nothing personal sits
 * in Redis.
 */

export const QUEUE_NAMES = { events: 'events', outbound: 'outbound' } as const;
export const QUEUE_PREFIX = 'replyo';

export interface ProcessEventJob {
  tenantId: string;
  eventId: string;
}

export interface SendMessageJob {
  tenantId: string;
  messageId: string;
}

/** Deterministic job IDs: adding the same job twice is a no-op (D-005). */
export const jobIds = {
  processEvent: (eventId: string) => `evt_${eventId}`,
  sendMessage: (messageId: string) => `send_${messageId}`,
};

const keep = { removeOnComplete: { age: 3_600 }, removeOnFail: { age: 7 * 24 * 3_600 } };

export const JOB_OPTIONS = {
  events: { attempts: 8, backoff: { type: 'exponential', delay: 2_000 }, ...keep },
  // 'custom' → sendBackoffMs below, which honours Telegram's retry_after.
  outbound: { attempts: 8, backoff: { type: 'custom' }, ...keep },
} satisfies Record<keyof typeof QUEUE_NAMES, JobsOptions>;

/**
 * For processes that only add jobs (api): fail fast while Redis is down. The event is
 * already safe in Postgres, and the reconciler re-queues it later (D-003).
 */
export function createProducerConnection(url: string): Redis {
  return new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
  });
}

/** For workers: BullMQ blocks on Redis and requires maxRetriesPerRequest: null. */
export function createWorkerConnection(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 5_000 });
}

export interface Queues {
  /** Redis key prefix. Workers read it from here, so producers and consumers always match. */
  readonly prefix: string;
  events: Queue<ProcessEventJob>;
  outbound: Queue<SendMessageJob>;
  close(): Promise<void>;
}

export function createQueues(connection: Redis, prefix = QUEUE_PREFIX): Queues {
  const events = new Queue<ProcessEventJob>(QUEUE_NAMES.events, {
    connection,
    prefix,
    defaultJobOptions: JOB_OPTIONS.events,
  });
  const outbound = new Queue<SendMessageJob>(QUEUE_NAMES.outbound, {
    connection,
    prefix,
    defaultJobOptions: JOB_OPTIONS.outbound,
  });
  return {
    prefix,
    events,
    outbound,
    close: async () => {
      await Promise.all([events.close(), outbound.close()]);
    },
  };
}

export const enqueueEvent = (queues: Pick<Queues, 'events'>, job: ProcessEventJob) =>
  queues.events.add('process-event', job, { jobId: jobIds.processEvent(job.eventId) });

export const enqueueSend = (queues: Pick<Queues, 'outbound'>, job: SendMessageJob) =>
  queues.outbound.add('send-message', job, { jobId: jobIds.sendMessage(job.messageId) });

/**
 * Retry delay for sends (ARCHITECTURE §4.5): exactly what Telegram asked for (retry_after),
 * otherwise min(5 s × 2^attempt, 10 min) — both plus 0–20% jitter, so retries don't stampede.
 */
export function sendBackoffMs(attemptsMade: number, err?: Error): number {
  const jitter = 1 + Math.random() * 0.2;
  const retryAfterMs = (err as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
    return Math.round(retryAfterMs * jitter);
  }
  const exponential = Math.min(5_000 * 2 ** Math.max(0, attemptsMade - 1), 600_000);
  return Math.round(exponential * jitter);
}
