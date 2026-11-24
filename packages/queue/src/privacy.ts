import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';

/**
 * The privacy queue (Phase 4, ARCHITECTURE §3): deleting people's data and the nightly
 * retention purge. Jobs carry IDs only, like every queue.
 *
 *   erase            one erasure request, queued when the dashboard asks (job ID erase_<id>)
 *   erasure-sweep    every 30 s: requests that are due (a person asked in a chat)
 *   purge-retention  every night: what is past each account's retention period
 */

export const PRIVACY_QUEUE = 'privacy';
export type PrivacyJobName = 'erase' | 'erasure-sweep' | 'purge-retention';

export interface EraseJob {
  tenantId: string;
  requestId: string;
}

export type PrivacyJobData = EraseJob | Record<string, never>;

export const PRIVACY_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { age: 3_600 },
  removeOnFail: { age: 7 * 24 * 3_600 },
} satisfies JobsOptions;

export const privacyJobIds = { erase: (requestId: string) => `erase_${requestId}` };

export type PrivacyQueue = Queue<PrivacyJobData, unknown, PrivacyJobName>;

export function createPrivacyQueue(connection: Redis, prefix: string): PrivacyQueue {
  return new Queue<PrivacyJobData, unknown, PrivacyJobName>(PRIVACY_QUEUE, {
    connection,
    prefix,
    defaultJobOptions: PRIVACY_JOB_OPTIONS,
  });
}

export const enqueueErasure = (queue: PrivacyQueue, job: EraseJob) =>
  queue.add('erase', job, { jobId: privacyJobIds.erase(job.requestId) });
