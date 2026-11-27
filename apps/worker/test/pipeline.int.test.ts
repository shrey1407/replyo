/**
 * The whole milestone-1 pipeline through the real queues: saved update → BullMQ `events`
 * job → `outbound` job → fake Telegram. Proves the Phase 1 "done when" items that live in
 * the queues: one reply per duplicate burst, flood control, pacing.
 */
import { randomBytes } from 'node:crypto';
import { addTextSource, recordTelegramUpdate, retryFailedMessage } from '@replyo/core';
import { createPool, schema, withTenant } from '@replyo/db';
import { createLogger } from '@replyo/observability';
import {
  createQueues,
  createWorkerConnection,
  enqueueEvent,
  enqueueIngest,
  enqueueSend,
  type Queues,
} from '@replyo/queue';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness, type TestBusiness } from '../../../test/harness.js';
import { TEST_REDIS_URL, testUrls } from '../../../test/support.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import { waitFor } from '../../../test/wait.js';
import { startJobWorkers, type JobWorkers } from '../src/jobs.js';
import { createRedisPacer } from '../src/pacer.js';

const prefix = `replyo-test-${randomBytes(4).toString('hex')}`;
const connection = createWorkerConnection(TEST_REDIS_URL);
let queues: Queues;
let workers: JobWorkers;
let h: Harness;
let shop: TestBusiness;
let nextUpdateId = 50_000;
let personCounter = 900_000_000;

/** What the webhook and the poller do: save first, then queue (D-003). */
async function deliver(update: Record<string, unknown>) {
  const result = await recordTelegramUpdate(h.db, {
    tenantId: shop.tenantId,
    channelId: shop.channelId,
    update: { ...update, update_id: update.update_id ?? (nextUpdateId += 1) },
  });
  if (result.status !== 'malformed' && result.needsProcessing) {
    await enqueueEvent(queues, { tenantId: shop.tenantId, eventId: result.eventId });
  }
}

const sentTo = (person: { userId: number }) =>
  shop.sent().filter((s) => String(s.params.chat_id) === String(person.userId));

async function consentedPerson() {
  const person = { userId: (personCounter += 1) };
  await deliver(textUpdate('/start', person));
  const notice = await waitFor(() => sentTo(person).find((s) => buttonsOf(s).length > 0), {
    what: 'the notice',
  });
  await deliver(buttonTap(buttonsOf(notice)[0]!, person));
  await waitFor(() => sentTo(person).length === 2 || undefined, { what: 'the consent thanks' });
  return person;
}

const pool = createPool(testUrls.app, {
  applicationName: 'test-pipeline',
  max: 2,
  onError: () => {},
});

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Pipeline Shop');
  queues = createQueues(connection, prefix);
  workers = startJobWorkers({
    connection,
    queues,
    aiDebounceMs: 300,
    // The reconciler with no waiting time, and only for this test's business.
    maintenance: { pool, waitSeconds: 0, sendingSeconds: 0, onlyTenants: [shop.tenantId] },
    core: { ...h.deps, pacer: createRedisPacer(connection) },
    logger: createLogger({ service: 'worker-test', level: 'silent' }),
  });
});

afterAll(async () => {
  await workers.close();
  await queues.events.obliterate({ force: true });
  await queues.ai.obliterate({ force: true });
  await queues.outbound.obliterate({ force: true });
  await queues.maintenance.obliterate({ force: true });
  await queues.ingest.obliterate({ force: true });
  await pool.end();
  await queues.close();
  await connection.quit();
  await h.close();
});

describe('the Phase 1 pipeline, through real queues', () => {
  it('round trip: /start → notice, Agree → thanks, a question → an AI reply', async () => {
    const person = await consentedPerson();
    await deliver(textUpdate('delivery kitne din mein hoti hai?', person));
    await waitFor(() => sentTo(person).some((s) => s.text.includes('(mock AI)')) || undefined, {
      what: 'the AI reply',
    });
  });

  it('answers a burst of 4 quick messages with one combined reply (D-007)', async () => {
    const person = await consentedPerson();
    const before = h.llm.requests.length;
    for (const text of ['hi', 'price?', 'the blue one', 'size XL']) {
      await deliver(textUpdate(text, person));
    }
    await waitFor(() => sentTo(person).length === 3 || undefined, { what: 'the reply' });
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // time for any extra reply
    expect(sentTo(person)).toHaveLength(3); // notice, thanks, one reply
    const calls = h.llm.requests.slice(before);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages.at(-1)!.content).toBe('hi\nprice?\nthe blue one\nsize XL');
  });

  it('the same update delivered 5 times gets exactly 1 reply (EC-N01)', async () => {
    const person = await consentedPerson();
    const update = {
      ...textUpdate('just one answer please', person),
      update_id: (nextUpdateId += 1),
    };
    await Promise.all(Array.from({ length: 5 }, () => deliver(update)));
    await waitFor(() => sentTo(person).length === 3 || undefined, { what: 'the reply' });
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // time for any duplicate to show up
    expect(sentTo(person)).toHaveLength(3); // notice, thanks, one reply
  });

  it("survives Telegram's flood control: waits retry_after, then delivers (EC-N29)", async () => {
    const person = await consentedPerson();
    // 3 s: longer than the second kept between messages to a chat, and shorter than the 5 s a
    // retry waits when Telegram names no time, so only retry_after explains the gap below.
    const { fake } = h.telegram;
    fake.injectFailure(shop.botId, {
      method: 'sendMessage',
      errorCode: 429,
      description: 'Too Many Requests: retry after 3',
      retryAfter: 3,
    });
    // The fake keeps only the calls that went through: note when it answered 429.
    const handle = fake.handle.bind(fake);
    let floodedAt: number | undefined;
    const watch = vi.spyOn(fake, 'handle').mockImplementation(async (...args) => {
      const reply = await handle(...args);
      if (reply[0] === 429) floodedAt ??= Date.now();
      return reply;
    });
    try {
      await deliver(textUpdate('are you open today?', person));
      await waitFor(() => sentTo(person).length === 3 || undefined, {
        what: 'the reply after flood control',
        timeoutMs: 10_000,
      });
    } finally {
      watch.mockRestore();
    }
    const delivered = fake
      .calls(shop.botId, 'sendMessage')
      .filter((c) => String(c.params.chat_id) === String(person.userId))
      .at(-1)!;
    expect(floodedAt).toBeDefined();
    const gap = delivered.at - floodedAt!;
    expect(gap).toBeGreaterThanOrEqual(2_900);
    expect(gap).toBeLessThan(5_000);
  });

  it('keeps at least a second between messages to the same chat (ARCHITECTURE §4.6)', async () => {
    const person = await consentedPerson();
    // Commands answer at once (no AI pause), so the two replies leave back to back.
    await deliver(textUpdate('/help', person));
    await deliver(textUpdate('/privacy', person));
    await waitFor(() => sentTo(person).length === 4 || undefined, { what: 'both replies' });
    const [third, fourth] = h.telegram.fake
      .calls(shop.botId, 'sendMessage')
      .filter((c) => String(c.params.chat_id) === String(person.userId))
      .slice(2);
    expect(fourth!.at - third!.at).toBeGreaterThanOrEqual(900);
  });

  it('sends a failed reply again at once when the team retries it — not after the reconciler', async () => {
    const person = await consentedPerson();
    h.telegram.fake.injectFailure(shop.botId, {
      method: 'sendMessage',
      errorCode: 400,
      description: 'Bad Request: message text is empty',
    });
    await deliver(textUpdate('/privacy', person));
    const failed = await waitFor(
      async () =>
        (
          await withTenant(h.db, shop.tenantId, (tx) =>
            tx
              .select({ id: schema.messages.id })
              .from(schema.messages)
              .innerJoin(
                schema.conversations,
                eq(schema.conversations.id, schema.messages.conversationId),
              )
              .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId))
              .where(
                and(
                  eq(schema.contacts.externalId, String(person.userId)),
                  eq(schema.messages.status, 'failed'),
                ),
              ),
          )
        )[0],
      { what: 'the failed reply' },
    );
    // Its send job is finished; the retry must not be swallowed by the same job ID.
    await retryFailedMessage(h.db, shop.tenantId, failed.id);
    await enqueueSend(queues, { tenantId: shop.tenantId, messageId: failed.id });
    await waitFor(() => sentTo(person).some((s) => s.text.includes('Privacy')) || undefined, {
      what: 'the retried reply',
      timeoutMs: 5_000,
    });
  });

  it('answers a message whose job was lost (Redis down): the reconciler re-queues it (§4.1)', async () => {
    const person = await consentedPerson();
    // Saved, but never queued — as when Redis is down during the webhook.
    const saved = await recordTelegramUpdate(h.db, {
      tenantId: shop.tenantId,
      channelId: shop.channelId,
      update: { ...textUpdate('anyone there?', person), update_id: (nextUpdateId += 1) },
    });
    if (saved.status === 'malformed') throw new Error('malformed');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sentTo(person)).toHaveLength(2); // nothing happened yet

    await queues.maintenance.add('reconcile', {});
    await waitFor(() => sentTo(person).some((s) => s.text.includes('(mock AI)')) || undefined, {
      what: 'the reply, after the reconciler',
    });
  });
});

describe("a bot's content, through the ingest queue (ARCHITECTURE §7)", () => {
  const statusOf = async (sourceId: string) => {
    const [row] = await withTenant(h.db, shop.tenantId, (tx) =>
      tx.select().from(schema.kbSources).where(eq(schema.kbSources.id, sourceId)),
    );
    return row?.status === 'ready' ? row : undefined;
  };

  it('reads saved content into searchable pieces', async () => {
    const source = await addTextSource(h.db, shop.tenantId, shop.replyoBotId, {
      title: 'Hours',
      text: 'Open 10 am to 8 pm, Monday to Saturday.',
    });
    await enqueueIngest(queues, {
      tenantId: shop.tenantId,
      sourceId: source.id,
      revision: source.revision,
    });
    const ready = await waitFor(() => statusOf(source.id), { what: 'the source, read' });
    expect(ready.stats).toMatchObject({ chunks: 1 });
  });

  it('reads content whose job was lost: the reconciler re-queues it (§4.1)', async () => {
    // Saved, but never queued — as when Redis is down while the owner adds it.
    const source = await addTextSource(h.db, shop.tenantId, shop.replyoBotId, {
      title: 'Returns',
      text: 'Returns within 7 days of delivery.',
    });
    await queues.maintenance.add('reconcile', {});
    await waitFor(() => statusOf(source.id), { what: 'the source, after the reconciler' });
  });
});
