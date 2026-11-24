/**
 * The worker's privacy jobs, on real BullMQ: an erase job, the sweep that turns due requests
 * into jobs, and the nightly purge.
 */
import { randomBytes } from 'node:crypto';
import { requestContactErasure } from '@replyo/core';
import { createPool } from '@replyo/db';
import { createLogger } from '@replyo/observability';
import { createPrivacyQueue, createWorkerConnection, enqueueErasure } from '@replyo/queue';
import { uuidv7 } from '@replyo/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { TEST_REDIS_URL, testUrls } from '../../../test/support.js';
import { textUpdate } from '../../../test/telegram-updates.js';
import { waitFor } from '../../../test/wait.js';
import { startPrivacyJobs } from '../src/privacy.js';

let h: Harness;
let shop: TestBusiness;
const pool = createPool(testUrls.app, {
  applicationName: 'test-privacy-jobs',
  max: 2,
  onError: () => {},
});
const connection = createWorkerConnection(TEST_REDIS_URL);
const prefix = `test-privacy-${randomBytes(4).toString('hex')}`;
const queue = createPrivacyQueue(connection, prefix);
let jobs: { close(): Promise<void> };
let person = 930_000_000 + Math.floor(Math.random() * 1_000_000);

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Jobs Shop');
  jobs = startPrivacyJobs({
    connection,
    prefix,
    db: h.db,
    pool,
    logger: createLogger({ service: 'worker-test', level: 'silent' }),
  });
});
afterAll(async () => {
  await jobs.close();
  await queue.close();
  connection.disconnect();
  await h.close();
  await pool.end();
});

async function someone() {
  const p = { userId: (person += 1) };
  await shop.receive(textUpdate('/start', p));
  const [contact] = await shop.query((tx) =>
    tx
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.externalId, String(p.userId))),
  );
  return contact!;
}

const exists = async (contactId: string) =>
  (
    await shop.query((tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)),
    )
  ).length > 0;

describe('privacy jobs', () => {
  it('runs an erase job the dashboard queued', async () => {
    const contact = await someone();
    const request = await requestContactErasure(h.db, {
      tenantId: shop.tenantId,
      contactId: contact.id,
      pepper: h.deps.pepper,
      requestedBy: uuidv7(),
    });
    await enqueueErasure(queue, { tenantId: shop.tenantId, requestId: request!.requestId });
    await waitFor(async () => !(await exists(contact.id)) || undefined, {
      what: 'the erase job',
      timeoutMs: 10_000,
    });
  });

  it('sweeps up a due request whose job never existed (saved first, D-003)', async () => {
    const contact = await someone();
    await requestContactErasure(h.db, {
      tenantId: shop.tenantId,
      contactId: contact.id,
      pepper: h.deps.pepper,
      requestedBy: uuidv7(),
    });
    await queue.add('erasure-sweep', {});
    await waitFor(async () => !(await exists(contact.id)) || undefined, {
      what: 'the sweep and its erase job',
      timeoutMs: 10_000,
    });
  });

  it('runs the retention purge', async () => {
    const job = await queue.add('purge-retention', {});
    await waitFor(async () => ((await job.getState()) === 'completed' ? true : undefined), {
      what: 'the purge',
      timeoutMs: 20_000,
    });
  });
});
