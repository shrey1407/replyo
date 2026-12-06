import {
  AiTurnBusyError,
  checkTelegramWebhooks,
  findStaleEmbeddings,
  findStuckWork,
  ingestSource,
  processEvent,
  resyncSource,
  runAiTurn,
  runBookingReminders,
  runSkillsHousekeeping,
  runUsageAlerts,
  sendOutboundMessage,
  SendPacedError,
  sweepBookingPayments,
  sweepBookings,
  WEEKLY_READS,
  type AiTurnDependencies,
  type IngestDependencies,
  type AlertMailer,
  type ProcessEventDependencies,
  type RazorpayClient,
  type SendDependencies,
} from '@replyo/core';
import type { Logger } from '@replyo/observability';
import {
  enqueueAiReply,
  enqueueIngest,
  enqueueSend,
  jobIds,
  QUEUE_NAMES,
  requeue,
  retryBackoffMs,
  sendBackoffMs,
  type AiReplyJob,
  type IngestJob,
  type MaintenanceJobName,
  type ProcessEventJob,
  type Queues,
  type SendMessageJob,
} from '@replyo/queue';
import { DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { startPrivacyJobs } from './privacy.js';
import { queueWeeklyReads, WEEKLY_READS_SCHEDULE } from './weekly-reads.js';

export interface JobWorkers {
  close(): Promise<void>;
}

/**
 * Housekeeping on a schedule (ARCHITECTURE §3). Schedulers live in Redis: however many workers
 * run, each tick runs once. Upserting is idempotent, so every start can do it.
 */
export async function scheduleMaintenance(queues: Pick<Queues, 'maintenance'>): Promise<void> {
  const { maintenance } = queues;
  await maintenance.upsertJobScheduler('reconcile', { every: 60_000 }, { name: 'reconcile' });
  await maintenance.upsertJobScheduler(
    'telegram-webhook-check',
    { every: 15 * 60_000 },
    { name: 'telegram-webhook-check' },
  );
  await maintenance.upsertJobScheduler(
    'skills-housekeeping',
    { every: 60_000 },
    { name: 'skills-housekeeping' },
  );
  await maintenance.upsertJobScheduler(
    'usage-alerts',
    { every: 5 * 60_000 },
    { name: 'usage-alerts' },
  );
  // Websites are read again every week, a few at a time (weekly-reads.ts).
  await maintenance.upsertJobScheduler('recrawl-sources', WEEKLY_READS_SCHEDULE, {
    name: 'recrawl-sources',
  });
  // Bookings (docs/BOOKINGS.md §3, §5): holds that ran out, approvals nobody handled in time.
  await maintenance.upsertJobScheduler(
    'bookings-sweep',
    { every: 60_000 },
    { name: 'bookings-sweep' },
  );
  // Bookings' advances (docs/BOOKINGS.md §12): every waiting payment link asked about at
  // Razorpay (no public address needed for webhooks), refunds that failed tried again.
  await maintenance.upsertJobScheduler(
    'booking-payments',
    { every: 60_000 },
    { name: 'booking-payments' },
  );
  // Bookings (§15): reminders before a booking, and the owners' email about a request that has
  // waited 30 minutes. A reminder goes within five minutes of its time.
  await maintenance.upsertJobScheduler(
    'booking-reminders',
    { every: 5 * 60_000 },
    { name: 'booking-reminders' },
  );
}

/**
 * The background workers (ARCHITECTURE §3): `events` turns saved events into conversations
 * and queued replies; `ai` writes the AI's answers; `outbound` delivers them; `ingest` reads
 * bots' content into searchable pieces. Concurrency, retries and limits per queue.
 */
export function startJobWorkers(options: {
  connection: Redis;
  /** Where jobs are added. Workers listen under the same Redis prefix. */
  queues: Pick<Queues, 'prefix' | 'events' | 'ai' | 'outbound' | 'maintenance' | 'ingest'>;
  core: ProcessEventDependencies &
    SendDependencies &
    AiTurnDependencies &
    IngestDependencies & {
      mailer?: AlertMailer;
      /** Razorpay, when its keys are set: a deleted account's subscription is cancelled first. */
      razorpay?: RazorpayClient | null;
      /**
       * Where Razorpay's API is, for businesses' own accounts (bookings' advances): the real
       * one, or the fake. Their keys come from each account's sealed payment account.
       */
      razorpayBaseUrl?: string;
      /** DASHBOARD_URL: owners' emails from the worker link to the dashboard when it's set. */
      dashboardUrl?: string;
    };
  /** The burst pause before an AI turn (D-007). */
  aiDebounceMs: number;
  /** Housekeeping (reconciler, webhook drift check). Off in tests that don't need it. */
  maintenance?: {
    pool: pg.Pool;
    waitSeconds?: number;
    sendingSeconds?: number;
    onlyTenants?: readonly string[];
    /** Where Telegram webhooks point (APP_BASE_URL): the drift check compares the whole URL. */
    webhookBaseUrl?: string;
    /** The weekly re-read's pace (WEEKLY_READS); tests make it small and quick. */
    weeklyReads?: { batch?: number; pauseMs?: number };
  };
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

  // Reading files and websites is slow and memory-hungry: two at a time per worker.
  const ingest = new Worker<IngestJob>(
    QUEUE_NAMES.ingest,
    async (job) => {
      const result = await ingestSource(core, job.data, { isLastAttempt: isLastAttempt(job) });
      return result.status;
    },
    {
      connection,
      prefix,
      concurrency: 2,
      settings: {
        backoffStrategy: (attemptsMade, _type, err) => retryBackoffMs(attemptsMade, err),
      },
    },
  );

  const maintenance = options.maintenance
    ? new Worker<Record<string, never>, unknown, MaintenanceJobName>(
        QUEUE_NAMES.maintenance,
        async (job, token) => {
          const deps = { ...core, pool: options.maintenance!.pool, logger };
          // Every week, websites are read again: a few at a time, this same job coming back
          // after a pause until none is due (weekly-reads.ts). It holds no worker meanwhile.
          if (job.name === 'recrawl-sources') {
            const { onlyTenants, weeklyReads } = options.maintenance!;
            const step = await queueWeeklyReads(
              { db: core.db, pool: deps.pool, queues },
              {
                ...(weeklyReads?.batch ? { batch: weeklyReads.batch } : {}),
                ...(onlyTenants ? { onlyTenants } : {}),
              },
            );
            if (step.queued > 0)
              logger.info({ sources: step.queued }, 'weekly website reads queued');
            if (step.more) {
              await job.moveToDelayed(
                Date.now() + (weeklyReads?.pauseMs ?? WEEKLY_READS.pauseMs),
                token,
              );
              throw new DelayedError();
            }
            return step;
          }
          if (job.name === 'telegram-webhook-check') {
            const { webhookBaseUrl } = options.maintenance!;
            return checkTelegramWebhooks({
              ...deps,
              ...(webhookBaseUrl ? { webhookBaseUrl } : {}),
            });
          }
          // Phase 5: handoff summaries, 15-minute alerts and owner emails.
          if (job.name === 'skills-housekeeping') {
            return runSkillsHousekeeping(deps, { onlyTenants: options.maintenance!.onlyTenants });
          }
          // Bookings: expired holds, approvals declined (their customers told), old labels.
          if (job.name === 'bookings-sweep') {
            const swept = await sweepBookings(deps, {
              onlyTenants: options.maintenance!.onlyTenants,
            });
            for (const send of swept.sends) await enqueueSend(queues, send);
            return {
              expired: swept.expired,
              declined: swept.declined,
              offersCleared: swept.offersCleared,
            };
          }
          // Bookings' advances: links asked about, slots let go, refunds tried (and the owners
          // emailed, through the outbox, when one keeps failing).
          if (job.name === 'booking-payments') {
            const swept = await sweepBookingPayments(
              {
                ...deps,
                services: {
                  keyring: core.keyring,
                  ...(core.razorpayBaseUrl ? { razorpayBaseUrl: core.razorpayBaseUrl } : {}),
                },
              },
              { onlyTenants: options.maintenance!.onlyTenants },
            );
            for (const send of swept.sends) await enqueueSend(queues, send);
            return { linksChecked: swept.linksChecked, refunds: swept.refunds };
          }
          // Bookings: reminders in customers' chats; requests waiting 30 minutes, to the owners.
          if (job.name === 'booking-reminders') {
            const done = await runBookingReminders(deps, {
              onlyTenants: options.maintenance!.onlyTenants,
            });
            for (const send of done.sends) await enqueueSend(queues, send);
            return {
              reminded: done.reminded,
              notReminded: done.notReminded,
              alerted: done.alerted,
            };
          }
          // Phase 6: usage emails at 80 % and 100 % (D-113).
          if (job.name === 'usage-alerts') {
            return runUsageAlerts({
              db: core.db,
              pool: options.maintenance!.pool,
              ...(core.mailer ? { mailer: core.mailer } : {}),
            });
          }
          // reconcile: put back on the queues whatever should be moving but isn't (§4.1).
          const stuck = await findStuckWork(deps, options.maintenance);
          let requeued = 0;
          for (const event of stuck.events) {
            if (
              await requeue(
                queues.events,
                'process-event',
                event,
                jobIds.processEvent(event.eventId),
              )
            )
              requeued += 1;
          }
          for (const turn of stuck.aiTurns) {
            const id = jobIds.aiReply(turn.conversationId, turn.messageId);
            if (await requeue(queues.ai, 'ai-reply', turn, id)) requeued += 1;
          }
          for (const send of stuck.sends) {
            if (
              await requeue(
                queues.outbound,
                'send-message',
                send,
                jobIds.sendMessage(send.messageId),
              )
            )
              requeued += 1;
          }
          for (const source of stuck.ingests) {
            const id = jobIds.ingest(source.sourceId, source.revision);
            if (await requeue(queues.ingest, 'ingest', source, id)) requeued += 1;
          }
          // Pieces embedded by another model can't be compared with new questions: re-read a
          // few sources a minute until every one uses the current model (D-014).
          const model = core.llm.embeddingModelId(core.embedding.model);
          const { onlyTenants } = options.maintenance!;
          const stale = (await findStaleEmbeddings(options.maintenance!.pool, model)).filter(
            (s) => !onlyTenants || onlyTenants.includes(s.tenantId),
          );
          for (const { tenantId, sourceId } of stale) {
            const source = await resyncSource(core.db, tenantId, sourceId);
            await enqueueIngest(queues, { tenantId, sourceId, revision: source.revision });
          }
          if (stale.length > 0) {
            logger.info({ sources: stale.length }, 're-embedding sources made by another model');
          }
          if (requeued > 0) {
            // Something got stuck: worth a look (ARCHITECTURE §4.1). IDs only in the log.
            logger.warn(
              {
                events: stuck.events.length,
                ai_turns: stuck.aiTurns.length,
                sends: stuck.sends.length,
                ingests: stuck.ingests.length,
                requeued,
              },
              'reconciler re-queued stuck work',
            );
          }
          return { requeued };
        },
        { connection, prefix, concurrency: 1 },
      )
    : undefined;

  // Privacy (Phase 4): erasure requests and the nightly retention purge (privacy.ts).
  const privacy = startPrivacyJobs({
    connection,
    prefix,
    db: core.db,
    pool: options.maintenance?.pool,
    // Imported orders keep keyed hashes of customers' phones and emails (Phase 5): erasure
    // matches them with the same pepper.
    pepper: core.pepper,
    // Accounts whose owners deleted them 30 days ago go for good (Phase 6, D-108). Without
    // Razorpay, one with a subscription still open waits for a run that has it.
    closing: {
      keyring: core.keyring,
      telegramBaseUrl: core.telegramBaseUrl,
      ...(core.mailer ? { mailer: core.mailer } : {}),
      razorpay: core.razorpay ?? null,
    },
    logger,
  });

  for (const [name, worker] of [
    ['events', events],
    ['ai', ai],
    ['outbound', outbound],
    ['ingest', ingest],
    ...(maintenance ? [['maintenance', maintenance] as const] : []),
  ] as const) {
    worker.on('failed', (job, err) => {
      logger.warn({ err, queue: name, job_id: job?.id, attempts: job?.attemptsMade }, 'job failed');
    });
    worker.on('error', (err) => logger.error({ err, queue: name }, 'worker error'));
  }

  return {
    // Lets running jobs finish (graceful shutdown, ARCHITECTURE §4.7).
    close: async () => {
      await Promise.all([
        events.close(),
        ai.close(),
        outbound.close(),
        ingest.close(),
        maintenance?.close(),
        privacy.close(),
      ]);
    },
  };
}
