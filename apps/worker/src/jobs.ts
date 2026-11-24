import {
  AiTurnBusyError,
  processEvent,
  runAiTurn,
  sendOutboundMessage,
  SendPacedError,
  type AiTurnDependencies,
  type ProcessEventDependencies,
  type SendDependencies,
} from '@replyo/core';
import type { Logger } from '@replyo/observability';
import {
  enqueueAiReply,
  enqueueSend,
  QUEUE_NAMES,
  retryBackoffMs,
  sendBackoffMs,
  type AiReplyJob,
  type ProcessEventJob,
  type Queues,
  type SendMessageJob,
} from '@replyo/queue';
import { DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';

export interface JobWorkers {
  close(): Promise<void>;
}

/**
 * The background workers (ARCHITECTURE §3): `events` turns saved events into conversations
 * and queued replies; `ai` writes the AI's answers; `outbound` delivers them. Concurrency,
 * retries and limits per queue.
 */
export function startJobWorkers(options: {
  connection: Redis;
  /** Where jobs are added. Workers listen under the same Redis prefix. */
  queues: Pick<Queues, 'prefix' | 'ai' | 'outbound'>;
  core: ProcessEventDependencies & SendDependencies & AiTurnDependencies;
  /** The burst pause before an AI turn (D-007). */
  aiDebounceMs: number;
  logger: Logger;
}): JobWorkers {
  const { connection, queues, core, logger } = options;
  const isLastAttempt = (job: { attemptsMade: number; opts: { attempts?: number } }) =>
    job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  // Same prefix as the queues: a worker under another prefix would wait forever, unseen.
  const { prefix } = queues;

  const events = new Worker<ProcessEventJob>(
    QUEUE_NAMES.events,
    async (job) => {
      const result = await processEvent(job.data, core);
      // Replies are already saved as `queued`; if this throws, the retried job queues them again.
      for (const messageId of result.sends) {
        await enqueueSend(queues, { tenantId: job.data.tenantId, messageId });
      }
      for (const turn of result.aiTurns) {
        await enqueueAiReply(
          queues,
          { tenantId: job.data.tenantId, ...turn },
          options.aiDebounceMs,
        );
      }
      return result.status;
    },
    { connection, prefix, concurrency: 20 },
  );

  const ai = new Worker<AiReplyJob>(
    QUEUE_NAMES.ai,
    async (job, token) => {
      try {
        const result = await runAiTurn(job.data, core, {
          leaseOwner: job.id ?? `ai-${job.data.messageId}`,
          isLastAttempt: isLastAttempt(job),
        });
        for (const messageId of result.sends) {
          await enqueueSend(queues, { tenantId: job.data.tenantId, messageId });
        }
        return result.status;
      } catch (err) {
        if (err instanceof AiTurnBusyError) {
          // Another turn is answering this chat: wait for it, without using up a retry.
          await job.moveToDelayed(Date.now() + err.waitMs, token);
          throw new DelayedError();
        }
        throw err;
      }
    },
    {
      connection,
      prefix,
      concurrency: 20,
      settings: {
        backoffStrategy: (attemptsMade, _type, err) => retryBackoffMs(attemptsMade, err),
      },
    },
  );

  const outbound = new Worker<SendMessageJob>(
    QUEUE_NAMES.outbound,
    async (job, token) => {
      try {
        return await sendOutboundMessage({ ...job.data, isLastAttempt: isLastAttempt(job) }, core);
      } catch (err) {
        if (err instanceof SendPacedError) {
          // Waiting for a rate limit isn't a failure: delay without using up a retry.
          await job.moveToDelayed(Date.now() + err.waitMs, token);
          throw new DelayedError();
        }
        throw err;
      }
    },
    {
      connection,
      prefix,
      concurrency: 10,
      // Stay under Telegram's ~30 messages/second (ARCHITECTURE §4.6).
      limiter: { max: 25, duration: 1_000 },
      settings: { backoffStrategy: (attemptsMade, _type, err) => sendBackoffMs(attemptsMade, err) },
    },
  );

  for (const [name, worker] of [
    ['events', events],
    ['ai', ai],
    ['outbound', outbound],
  ] as const) {
    worker.on('failed', (job, err) => {
      logger.warn({ err, queue: name, job_id: job?.id, attempts: job?.attemptsMade }, 'job failed');
    });
    worker.on('error', (err) => logger.error({ err, queue: name }, 'worker error'));
  }

  return {
    // Lets running jobs finish (graceful shutdown, ARCHITECTURE §4.7).
    close: async () => {
      await Promise.all([events.close(), ai.close(), outbound.close()]);
    },
  };
}
