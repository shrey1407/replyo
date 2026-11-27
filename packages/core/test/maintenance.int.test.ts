/**
 * Self-healing (ARCHITECTURE §4.1, §18.7): the reconciler finds work that should be moving but
 * isn't, and the drift check notices a webhook someone else changed.
 */
import { createPool, schema, withTenant } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeBotToken, newBotId } from '../../../test/fake-telegram.js';
import { createHarness, type Harness, type TestBusiness } from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { createTestTenant } from '../../../test/tenants.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  addMember,
  addTextSource,
  checkTelegramWebhooks,
  connectTelegramBot,
  createMemoryMailer,
  findStuckWork,
  processEvent,
  recordTelegramUpdate,
} from '../src/index.js';

let h: Harness;
let shop: TestBusiness;
const pool = createPool(testUrls.app, {
  applicationName: 'test-maintenance',
  max: 2,
  onError: () => {},
});
let personCounter = 840_000_000;
let updateCounter = 950_000;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Repair Shop');
});
afterAll(async () => {
  await h.close();
  await pool.end();
});

async function consented(person = { userId: (personCounter += 1) }) {
  await shop.receive(textUpdate('/start', person));
  const notice = shop.sent().findLast((s) => String(s.params.chat_id) === String(person.userId));
  await shop.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  return person;
}

const save = (update: Record<string, unknown>) =>
  recordTelegramUpdate(h.db, {
    tenantId: shop.tenantId,
    channelId: shop.channelId,
    update: { ...update, update_id: (updateCounter += 1) },
  });

/** Everything stuck right now, as far as this test's business is concerned. */
const stuckNow = async () => {
  const work = await findStuckWork({ pool, db: h.db }, { waitSeconds: 0, sendingSeconds: 0 });
  const mine = <T extends { tenantId: string }>(items: T[]) =>
    items.filter((item) => item.tenantId === shop.tenantId);
  return {
    events: mine(work.events),
    aiTurns: mine(work.aiTurns),
    sends: mine(work.sends),
    ingests: mine(work.ingests),
  };
};

describe('the reconciler', () => {
  it('finds a saved event whose job was lost', async () => {
    const saved = await save(textUpdate('hello?', { userId: (personCounter += 1) }));
    if (saved.status === 'malformed') throw new Error('malformed');
    expect((await stuckNow()).events).toContainEqual({
      tenantId: shop.tenantId,
      eventId: saved.eventId,
    });
  });

  it("finds an unanswered message — the chat's newest — once no AI turn holds the chat", async () => {
    const person = await consented();
    const first = await save(textUpdate('is it in stock?', person));
    const second = await save(textUpdate('the red one', person));
    if (first.status === 'malformed' || second.status === 'malformed') throw new Error('malformed');
    await processEvent({ tenantId: shop.tenantId, eventId: first.eventId }, h.deps);
    const later = await processEvent({ tenantId: shop.tenantId, eventId: second.eventId }, h.deps);
    const newest = later.aiTurns[0]!;

    const turns = (await stuckNow()).aiTurns.filter(
      (t) => t.conversationId === newest.conversationId,
    );
    expect(turns).toEqual([{ tenantId: shop.tenantId, ...newest }]);

    // A turn holding the chat is working on it: nothing to re-queue.
    await shop.query((tx) =>
      tx
        .update(schema.conversations)
        .set({ aiLeaseOwner: 'busy-job', aiLeaseExpiresAt: new Date(Date.now() + 60_000) })
        .where(eq(schema.conversations.id, newest.conversationId)),
    );
    expect((await stuckNow()).aiTurns.some((t) => t.conversationId === newest.conversationId)).toBe(
      false,
    );
  });

  it('finds queued replies, and puts a reply stuck mid-send back in the queue (D-006)', async () => {
    const person = await consented();
    const result = await shop.receive(textUpdate('/help', person), { deliver: false });
    const queuedId = result.sends[0]!;
    expect((await stuckNow()).sends).toContainEqual({
      tenantId: shop.tenantId,
      messageId: queuedId,
    });

    // Its worker died during the API call: the message was left "sending".
    await shop.query((tx) =>
      tx.update(schema.messages).set({ status: 'sending' }).where(eq(schema.messages.id, queuedId)),
    );
    expect((await stuckNow()).sends).toContainEqual({
      tenantId: shop.tenantId,
      messageId: queuedId,
    });
    const [row] = await shop.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, queuedId)),
    );
    expect(row?.status).toBe('queued');
  });

  it('finds content that was saved but never read, with its current revision (§7)', async () => {
    const source = await addTextSource(h.db, shop.tenantId, shop.replyoBotId, {
      title: 'Hours',
      text: 'Open 10 to 8.',
    });
    expect((await stuckNow()).ingests).toContainEqual({
      tenantId: shop.tenantId,
      sourceId: source.id,
      revision: 0,
    });
    await shop.query((tx) =>
      tx
        .update(schema.kbSources)
        .set({ status: 'ready' })
        .where(eq(schema.kbSources.id, source.id)),
    );
    expect((await stuckNow()).ingests.some((i) => i.sourceId === source.id)).toBe(false);
  });

  it('leaves recent work alone (the default waits are 2 and 5 minutes)', async () => {
    const saved = await save(textUpdate('just now', { userId: (personCounter += 1) }));
    if (saved.status === 'malformed') throw new Error('malformed');
    const work = await findStuckWork({ pool, db: h.db });
    expect(work.events.some((e) => e.eventId === saved.eventId)).toBe(false);
  });
});

describe('the webhook drift check (EC-N31)', () => {
  it('notices a webhook someone else changed, and takes the bot out of service', async () => {
    const tenantId = await createTestTenant(h.db, 'Webhook Shop');
    const botId = newBotId();
    const { channelId } = await connectTelegramBot({
      ...h.deps,
      tenantId,
      botId: tenantId,
      token: fakeBotToken(botId),
      transport: 'webhook',
      webhookBaseUrl: 'https://replyo.test',
    });
    const deps = { ...h.deps, pool, logger: quiet };

    const first = await checkTelegramWebhooks(deps);
    expect(first.drifted).not.toContain(channelId);

    // Someone with the token points the bot at their own server.
    await h.telegram.fake.handle(botId, 'setWebhook', { url: 'https://attacker.example/hook' });
    const setWebhooks = h.telegram.fake.calls(botId, 'setWebhook').length;
    const second = await checkTelegramWebhooks(deps);
    expect(second.drifted).toContain(channelId);

    const [row] = await h.db.transaction(async (tx) => {
      await tx.execute(`SELECT set_config('app.tenant_id', '${tenantId}', true)`);
      return tx
        .select({ status: schema.channels.status, error: schema.telegramBots.lastWebhookError })
        .from(schema.channels)
        .innerJoin(schema.telegramBots, eq(schema.telegramBots.channelId, schema.channels.id))
        .where(eq(schema.channels.id, channelId));
    });
    expect(row).toMatchObject({
      status: 'error',
      error: expect.stringContaining('revoke') as unknown,
    });
    // We never quietly set it back: whoever changed it holds the token.
    expect(h.telegram.fake.calls(botId, 'setWebhook')).toHaveLength(setWebhooks);
  });

  it('catches our own path on someone else’s host, and tells the owners what to do', async () => {
    const tenantId = await createTestTenant(h.db, 'Copied Path Shop');
    const [owner] = await h.db
      .insert(schema.authUsers)
      .values({ name: 'Meera', email: `${uuidv7()}@owner.example` })
      .returning();
    await withTenant(h.db, tenantId, (tx) => addMember(tx, tenantId, owner!.id, 'owner'));
    const botId = newBotId();
    const { channelId } = await connectTelegramBot({
      ...h.deps,
      tenantId,
      botId: tenantId,
      token: fakeBotToken(botId),
      transport: 'webhook',
      webhookBaseUrl: 'https://replyo.test/',
    });
    const mailer = createMemoryMailer();
    const deps = { ...h.deps, pool, logger: quiet, webhookBaseUrl: 'https://replyo.test', mailer };
    expect((await checkTelegramWebhooks(deps)).drifted).not.toContain(channelId);

    // The same path, on the attacker's server: only the whole URL tells them apart.
    const [ours] = h.telegram.fake.calls(botId, 'setWebhook');
    const path = new URL(String(ours!.params.url)).pathname;
    await h.telegram.fake.handle(botId, 'setWebhook', { url: `https://attacker.example${path}` });
    expect((await checkTelegramWebhooks(deps)).drifted).toContain(channelId);

    const told = mailer.sent.filter((m) => m.to === owner!.email);
    expect(told).toHaveLength(1);
    expect(told[0]!.subject).toContain('Telegram bot @');
    expect(told[0]!.text).toContain('/revoke');
  });
});
