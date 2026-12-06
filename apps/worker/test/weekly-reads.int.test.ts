/**
 * The weekly re-read through the real queues: its schedule (Sundays, 04:00 in India), and a run
 * that reads every due website a few at a time — the job coming back after each pause — until
 * none is due.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { addWebsiteSource, createSafeFetcher, ingestSource } from '@replyo/core';
import { createPool, schema, withTenant } from '@replyo/db';
import { createLogger } from '@replyo/observability';
import { createQueues, createWorkerConnection, type Queues } from '@replyo/queue';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../../../test/harness.js';
import { TEST_REDIS_URL, testUrls } from '../../../test/support.js';
import { createTestTenant } from '../../../test/tenants.js';
import { waitFor } from '../../../test/wait.js';
import { scheduleMaintenance, startJobWorkers, type JobWorkers } from '../src/jobs.js';
import { createRedisPacer } from '../src/pacer.js';

const connection = createWorkerConnection(TEST_REDIS_URL);
const prefix = `test-weekly-${randomBytes(4).toString('hex')}`;
let queues: Queues;
let workers: JobWorkers;
let h: Harness;
let tenantId: string;
let server: Server;
let port: number;

const pool = createPool(testUrls.app, {
  applicationName: 'test-weekly-jobs',
  max: 2,
  onError: () => {},
});
/** Superuser, only to backdate rows: the updated_at trigger would undo it for anyone else. */
const admin = createPool(testUrls.adminInTestDb, {
  applicationName: 'test-weekly-jobs-admin',
  max: 1,
  onError: () => {},
});

const page = (title: string, text: string) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${text} ${'More details for our customers. '.repeat(4)}</p></article></body></html>`;

beforeAll(async () => {
  h = await createHarness();
  tenantId = await createTestTenant(h.db, 'Weekly Shop');
  server = createServer((req, res) => {
    if (req.url?.startsWith('/site-')) {
      res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(page(req.url, `Open daily at ${req.url}.`));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  queues = createQueues(connection, prefix);
  workers = startJobWorkers({
    connection,
    queues,
    aiDebounceMs: 300,
    // Only this test's account, one website at a time, and short pauses.
    maintenance: { pool, onlyTenants: [tenantId], weeklyReads: { batch: 1, pauseMs: 100 } },
    core: {
      ...h.deps,
      pacer: createRedisPacer(connection),
      fetcher: createSafeFetcher({ allowAddress: (a) => a === '127.0.0.1', allowPorts: [port] }),
    },
    logger: createLogger({ service: 'worker-test', level: 'silent' }),
  });
});

afterAll(async () => {
  await workers.close();
  for (const queue of [
    queues.events,
    queues.ai,
    queues.outbound,
    queues.maintenance,
    queues.ingest,
  ]) {
    await queue.obliterate({ force: true });
  }
  await queues.close();
  await connection.quit();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all([pool.end(), admin.end()]);
  await h.close();
});

async function backdate(sourceId: string, days: number) {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    await client.query(
      `UPDATE kb_sources SET updated_at = now() - make_interval(days => $2),
                             last_synced_at = now() - make_interval(days => $2)
        WHERE id = $1`,
      [sourceId, days],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

const sourceOf = async (sourceId: string) =>
  (
    await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.kbSources).where(eq(schema.kbSources.id, sourceId)),
    )
  )[0]!;

describe('the weekly re-read', () => {
  it('is scheduled for Sundays at 04:00 in India, with the other housekeeping', async () => {
    // Its own queues: the schedule is only looked at, never run, here.
    const scheduled = createQueues(connection, `${prefix}-schedule`);
    try {
      await scheduleMaintenance(scheduled);
      const weekly = await scheduled.maintenance.getJobScheduler('recrawl-sources');
      expect(weekly).toMatchObject({
        name: 'recrawl-sources',
        pattern: '0 4 * * 0',
        tz: 'Asia/Kolkata',
      });
      // The next run is a Sunday, at 04:00 in India.
      const next = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        weekday: 'long',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(weekly!.next!));
      expect(next).toBe('Sunday 04:00');
      const all = await scheduled.maintenance.getJobSchedulers();
      expect(all.map((s) => s.key).sort()).toEqual([
        'booking-payments',
        'booking-reminders',
        'bookings-sweep',
        'reconcile',
        'recrawl-sources',
        'skills-housekeeping',
        'telegram-webhook-check',
        'usage-alerts',
      ]);
      // Reminders before bookings go within five minutes of their time (docs/BOOKINGS.md §15).
      expect(await scheduled.maintenance.getJobScheduler('booking-reminders')).toMatchObject({
        name: 'booking-reminders',
        every: 5 * 60_000,
      });
    } finally {
      await scheduled.maintenance.obliterate({ force: true });
      await scheduled.close();
    }
  });

  it('reads every due website, a few at a time, until none is due', async () => {
    const local = {
      ...h.deps,
      fetcher: createSafeFetcher({ allowAddress: (a) => a === '127.0.0.1', allowPorts: [port] }),
    };
    const ids: string[] = [];
    for (const name of ['site-a', 'site-b']) {
      const source = await addWebsiteSource(h.db, tenantId, tenantId, {
        url: `http://127.0.0.1:${port}/${name}`,
      });
      await ingestSource(local, { tenantId, sourceId: source.id });
      await backdate(source.id, 8);
      ids.push(source.id);
    }
    // Read just now: not due.
    const recent = await addWebsiteSource(h.db, tenantId, tenantId, {
      url: `http://127.0.0.1:${port}/site-c`,
    });
    await ingestSource(local, { tenantId, sourceId: recent.id });
    const recentBefore = await sourceOf(recent.id);

    const started = Date.now();
    const job = await queues.maintenance.add('recrawl-sources', {});
    for (const id of ids) {
      await waitFor(
        async () => {
          const source = await sourceOf(id);
          return source.status === 'ready' && source.lastSyncedAt!.getTime() >= started;
        },
        { what: 'a weekly read', timeoutMs: 15_000 },
      );
    }
    // The job ends once nothing is due. It ran a step at a time — one site, the other, then
    // none due, at least — and none of its pauses counted as a failed try.
    await waitFor(async () => (await job.getState()) === 'completed', {
      what: 'the weekly job to finish',
      timeoutMs: 15_000,
    });
    const done = (await queues.maintenance.getJob(job.id!))!;
    expect(done.attemptsStarted).toBeGreaterThanOrEqual(3);
    expect(done.attemptsMade).toBeLessThanOrEqual(1);
    expect(done.failedReason).toBeUndefined();
    expect(done.returnvalue).toEqual({ queued: 0, more: false });
    // Each read was its own revision, as "Read again" makes it.
    for (const id of ids) expect((await sourceOf(id)).revision).toBe(1);
    expect(await sourceOf(recent.id)).toMatchObject({
      revision: 0,
      lastSyncedAt: recentBefore.lastSyncedAt,
    });
  });
});
