import {
  accountDeletedMessage,
  closeDueAccounts,
  rollupAll,
  findPendingErasures,
  processErasure,
  purgeRetention,
  type AlertMailer,
} from '@replyo/core';
import type { Keyring } from '@replyo/crypto';
import type { Db } from '@replyo/db';
import type { Logger } from '@replyo/observability';
import {
  createPrivacyQueue,
  PRIVACY_QUEUE,
  privacyJobIds,
  requeue,
  type EraseJob,
  type PrivacyJobData,
  type PrivacyJobName,
} from '@replyo/queue';
import { DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type pg from 'pg';

/**
 * Privacy jobs (Phase 4, D-075, D-076): deleting people's data when they ask, and the nightly
 * retention purge. A person's request in a chat is saved in Postgres first; a sweep every 30
 * seconds turns due requests into jobs, so a lost job can't lose a request (D-003). The
 * dashboard's requests are queued at once.
 */
export function startPrivacyJobs(options: {
  connection: Redis;
  prefix: string;
  db: Db;
  /** For the sweep and the purge, which look across accounts; off in tests that don't need it. */
  pool?: pg.Pool;
  /** IDENTITY_HASH_PEPPER, to find imported orders by keyed hashes (processErasure). */
  pepper?: string;
  /**
   * Deleting accounts whose 30 days are up (D-108), after the nightly purge: Telegram is told
   * to stop with each bot's own token, and the owners are emailed. Off when not given.
   */
  closing?: { keyring: Keyring; telegramBaseUrl: string; mailer?: AlertMailer };
  logger: Logger;
}): { close(): Promise<void> } {
  const { db, pool, logger } = options;
  const queue = createPrivacyQueue(options.connection, options.prefix);

  const worker = new Worker<PrivacyJobData, unknown, PrivacyJobName>(
    PRIVACY_QUEUE,
    async (job, token) => {
      if (job.name === 'erase') {
        const data = job.data as EraseJob;
        const result = await processErasure(db, data, { pepper: options.pepper });
        if (result.status === 'not_yet') {
          // The person's last message is still on its way, or it isn't time yet.
          await job.moveToDelayed(Date.now() + 15_000, token);
          throw new DelayedError();
        }
        if (result.status === 'done') {
          // IDs and counts only (D-023).
          logger.info(
            { tenant_id: data.tenantId, request_id: data.requestId, ...result.counts },
            'personal data erased',
          );
        }
        return result.status;
      }
      if (!pool) return 'skipped';
      if (job.name === 'erasure-sweep') {
        const due = await findPendingErasures(pool);
        for (const item of due) {
          await requeue(queue, 'erase', item, privacyJobIds.erase(item.requestId));
        }
        return { due: due.length };
      }
      const result = await purgeRetention({ db, pool });
      logger.info(
        { accounts: result.accounts, sessions: result.sessions, ...result.totals },
        'retention purge finished',
      );
      if (options.closing) {
        const { mailer, ...cleanup } = options.closing;
        const closed = await closeDueAccounts({ db, pool, logger, ...cleanup });
        for (const account of closed) {
          // IDs only in the logs (D-023); the owners hear by email.
          logger.info({ tenant_id: account.tenantId }, 'account deleted after 30 days');
          for (const owner of account.owners) {
            await mailer
              ?.send(
                accountDeletedMessage({
                  to: owner.email,
                  name: owner.name,
                  accountName: account.name,
                }),
              )
              .catch((err: unknown) => logger.warn({ err }, 'account deleted email failed'));
          }
        }
      }
      // Insights' and costs' rollups (D-112, D-113): the days since the last night.
      const rolled = await rollupAll({ db, pool });
      logger.info(rolled, 'insights rolled up');
      return result.totals;
    },
    { connection: options.connection, prefix: options.prefix, concurrency: 2 },
  );
  worker.on('failed', (job, err) => {
    logger.warn({ err, queue: PRIVACY_QUEUE, job_id: job?.id }, 'job failed');
  });
  worker.on('error', (err) => logger.error({ err, queue: PRIVACY_QUEUE }, 'worker error'));

  if (pool) {
    // Schedules live in Redis: however many workers run, each tick runs once.
    const schedule = async () => {
      await queue.upsertJobScheduler('erasure-sweep', { every: 30_000 }, { name: 'erasure-sweep' });
      await queue.upsertJobScheduler(
        'purge-retention',
        { pattern: '30 3 * * *', tz: 'Asia/Kolkata' },
        { name: 'purge-retention' },
      );
    };
    schedule().catch((err: unknown) => logger.error({ err }, 'privacy schedules not set'));
  }

  return {
    close: async () => {
      await worker.close();
      await queue.close();
    },
  };
}
