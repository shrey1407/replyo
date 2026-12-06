import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';

/**
 * Queue names, job shapes, job IDs and retry policies (ARCHITECTURE §3, D-008).
 * Jobs carry IDs only — never message text or phone numbers — so nothing personal sits
 * in Redis.
 */

export const QUEUE_NAMES = {
  events: 'events',
  ai: 'ai',
  outbound: 'outbound',
  maintenance: 'maintenance',
  ingest: 'ingest',
} as const;
export const QUEUE_PREFIX = 'replyo';

export interface ProcessEventJob {
  tenantId: string;
  eventId: string;
}

/** One customer message waiting for the AI; the turn answers every unanswered one (D-007). */
export interface AiReplyJob {
  tenantId: string;
  conversationId: string;
  messageId: string;
}

/** Housekeeping on a schedule (ARCHITECTURE §3); the job's name says which. */
export type MaintenanceJobName =
  | 'reconcile'
  | 'telegram-webhook-check'
  | 'skills-housekeeping'
  // Phase 6 (D-113): emails at 80 % and 100 % of a bot's daily budget or the plan's replies.
  | 'usage-alerts'
  // Every week: websites read again, a few at a time (apps/worker/src/weekly-reads.ts).
  | 'recrawl-sources'
  // Every minute: holds that ran out, approvals nobody handled, old slot labels (bookings).
  | 'bookings-sweep'
  // Every minute: advances' payment links asked about at Razorpay, refunds retried (bookings
  // milestone 2).
  | 'booking-payments'
  // Every five minutes: reminders before bookings, and requests left waiting for approval.
  | 'booking-reminders';

export interface SendMessageJob {
  tenantId: string;
  messageId: string;
}

/** Read one content source into searchable pieces (ARCHITECTURE §7). */
export interface IngestJob {
  tenantId: string;
  sourceId: string;
  /**
   * The content revision that asked for this read. It's part of the job ID, so every change
   * gets its own job, even while an earlier read of the same source is still running.
   */
  revision: number;
}

/** Deterministic job IDs: adding the same job twice is a no-op (D-005). */
export const jobIds = {
  processEvent: (eventId: string) => `evt_${eventId}`,
  aiReply: (conversationId: string, messageId: string) => `ai_${conversationId}_${messageId}`,
  sendMessage: (messageId: string) => `send_${messageId}`,
  ingest: (sourceId: string, revision: number) => `ingest_${sourceId}_${revision}`,
};

const keep = { removeOnComplete: { age: 3_600 }, removeOnFail: { age: 7 * 24 * 3_600 } };

export const JOB_OPTIONS = {
  events: { attempts: 8, backoff: { type: 'exponential', delay: 2_000 }, ...keep },
  // 'custom' → retryBackoffMs, which honours the LLM provider's Retry-After.
  ai: { attempts: 3, backoff: { type: 'custom' }, ...keep },
  // 'custom' → sendBackoffMs below, which honours Telegram's retry_after.
  outbound: { attempts: 8, backoff: { type: 'custom' }, ...keep },
  maintenance: { attempts: 3, backoff: { type: 'exponential', delay: 10_000 }, ...keep },
  // 'custom' → retryBackoffMs: embedding outages honour the provider's Retry-After too.
  ingest: { attempts: 5, backoff: { type: 'custom' }, ...keep },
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
  ai: Queue<AiReplyJob>;
  outbound: Queue<SendMessageJob>;
  maintenance: Queue<Record<string, never>, unknown, MaintenanceJobName>;
  ingest: Queue<IngestJob>;
  close(): Promise<void>;
}

export function createQueues(connection: Redis, prefix = QUEUE_PREFIX): Queues {
  const events = new Queue<ProcessEventJob>(QUEUE_NAMES.events, {
    connection,
    prefix,
    defaultJobOptions: JOB_OPTIONS.events,
  });
  const ai = new Queue<AiReplyJob>(QUEUE_NAMES.ai, {
    connection,
    prefix,
    defaultJobOptions: JOB_OPTIONS.ai,
  });
  const outbound = new Queue<SendMessageJob>(QUEUE_NAMES.outbound, {
    connection,
    prefix,
    defaultJobOptions: JOB_OPTIONS.outbound,
  });
  const maintenance = new Queue<Record<string, never>, unknown, MaintenanceJobName>(
    QUEUE_NAMES.maintenance,
    { connection, prefix, defaultJobOptions: JOB_OPTIONS.maintenance },
  );
  const ingest = new Queue<IngestJob>(QUEUE_NAMES.ingest, {
    connection,
    prefix,
    defaultJobOptions: JOB_OPTIONS.ingest,
  });
  return {
    prefix,
    events,
    ai,
    outbound,
    maintenance,
    ingest,
    close: async () => {
      await Promise.all([
        events.close(),
        ai.close(),
        outbound.close(),
        maintenance.close(),
        ingest.close(),
      ]);
    },
  };
}

export const enqueueEvent = (queues: Pick<Queues, 'events'>, job: ProcessEventJob) =>
  queues.events.add('process-event', job, { jobId: jobIds.processEvent(job.eventId) });

/**
 * Trailing debounce (D-007): every message schedules its own turn after `delayMs`; only the
 * newest unanswered message's turn goes on to answer, the others exit at once.
 */
export const enqueueAiReply = (queues: Pick<Queues, 'ai'>, job: AiReplyJob, delayMs: number) =>
  queues.ai.add('ai-reply', job, {
    jobId: jobIds.aiReply(job.conversationId, job.messageId),
    delay: delayMs,
  });

/**
 * For the reconciler: queue a job again. A job that's waiting, delayed or running is left alone
 * (it will run). One that already finished is removed first — otherwise BullMQ would silently
 * ignore the new job, because its ID is still taken.
 */
export async function requeue<T extends object>(
  queue: Queue<T>,
  name: string,
  data: T,
  jobId: string,
): Promise<boolean> {
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state !== 'completed' && state !== 'failed') return false;
    await existing.remove();
  }
  await (queue as Queue).add(name, data, { jobId });
  return true;
}

/**
 * A reply can be queued again after its job finished — the inbox's "Retry" on a failed one —
 * so a finished job with its ID is replaced (requeue), not silently kept. Sending checks the
 * message's own status first, so a reply already sent is never sent twice.
 */
export const enqueueSend = (queues: Pick<Queues, 'outbound'>, job: SendMessageJob) =>
  requeue(queues.outbound, 'send-message', job, jobIds.sendMessage(job.messageId));

export const enqueueIngest = (queues: Pick<Queues, 'ingest'>, job: IngestJob) =>
  queues.ingest.add('ingest', job, { jobId: jobIds.ingest(job.sourceId, job.revision) });

/**
 * Retry delay for sends (ARCHITECTURE §4.5): exactly what Telegram asked for (retry_after),
 * otherwise min(5 s × 2^attempt, 10 min) — both plus 0–20% jitter, so retries don't stampede.
 */
export function sendBackoffMs(attemptsMade: number, err?: Error): number {
  return retryBackoffMs(attemptsMade, err);
}

/** Shared retry delay: the server's own Retry-After when it sent one, else exponential. */
export function retryBackoffMs(attemptsMade: number, err?: Error): number {
  const jitter = 1 + Math.random() * 0.2;
  const retryAfterMs = (err as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
    return Math.round(retryAfterMs * jitter);
  }
  const exponential = Math.min(5_000 * 2 ** Math.max(0, attemptsMade - 1), 600_000);
  return Math.round(exponential * jitter);
}
export * from './privacy.js';
