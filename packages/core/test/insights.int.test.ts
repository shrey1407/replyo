/**
 * Insights and costs (Phase 6, D-112, D-113): what the numbers count, that the nightly rollup
 * and the live "today" agree, WhatsApp's charges priced from Meta's own word and the dated
 * rupee list, the 80 % / 100 % emails going once, and 👍/👎 only on the AI's answers.
 * Maps to EC-K100 – EC-K106.
 */
import { randomBytes } from 'node:crypto';
import { createPool } from '@replyo/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHarness,
  schema,
  type Harness,
  type TestBusiness,
  type WhatsAppTestBusiness,
} from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  addMember,
  costRows,
  createMemoryMailer,
  insightsFor,
  rollupAccount,
  usageAlertsFor,
  webChat,
} from '../src/index.js';

const { bots, handoffs, llmRuns, messages } = schema;

let h: Harness;
const ops = createPool(testUrls.ops, {
  applicationName: 'test-insights-ops',
  max: 1,
  onError: () => {},
});
const app = createPool(testUrls.app, {
  applicationName: 'test-insights',
  max: 1,
  onError: () => {},
});
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
  await Promise.all([ops.end(), app.end()]);
});

let people = 800_000;
const newPerson = () => ({ userId: (people += 1), languageCode: 'en' });
async function consented(business: TestBusiness, person = newPerson()) {
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId));
  await business.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  return person;
}
const tomorrow = () => new Date(Date.now() + 86_400_000);

describe('insights (D-112)', () => {
  it('count first replies, the AI alone, handoffs and pickups; the rollup agrees with live', async () => {
    const shop = await h.business('Insight Shop');
    // Content to answer from: the AI's understand step (which names the topic) runs only then.
    await shop.query(async (tx) => {
      const [source] = await tx
        .insert(schema.kbSources)
        .values({
          tenantId: shop.tenantId,
          botId: shop.replyoBotId,
          kind: 'text',
          title: 'Delivery',
          content: 'We deliver across India in 3-5 days.',
          status: 'ready',
        })
        .returning({ id: schema.kbSources.id });
      await tx.execute(sql`
        INSERT INTO kb_chunks (tenant_id, bot_id, source_id, version, ordinal, content, token_count,
                               embedding, embedding_model)
        VALUES (${shop.tenantId}, ${shop.replyoBotId}, ${source!.id}, 0, 0,
                'We deliver across India in 3-5 days.', 9,
                array_fill(0.01, ARRAY[1536])::vector, 'text-embedding-3-small')`);
    });
    const answered = await consented(shop);
    await shop.receive(textUpdate('Do you deliver to Pune quickly?', answered));
    const wantsPerson = await consented(shop);
    // In words, not the /human command: commands aren't conversation.
    await shop.receive(textUpdate('I want to talk to a human please', wantsPerson));
    // Someone on the team takes the waiting chat a little later.
    await shop.query((tx) =>
      tx
        .update(handoffs)
        .set({ claimedAt: sql`created_at + interval '90 seconds'` })
        .where(eq(handoffs.botId, shop.replyoBotId)),
    );

    const live = await insightsFor(h.db, shop.tenantId, { days: 7 });
    expect(live.totals.conversations).toBe(2);
    expect(live.totals.aiAlone).toBe(1);
    expect(live.totals.handedOff).toBe(1);
    expect(live.totals.firstReplyMedianSeconds).not.toBeNull();
    expect(live.totals.pickupMedianSeconds).toBe(90);
    expect(live.byApp).toEqual([
      expect.objectContaining({ channelType: 'telegram', conversations: 2 }),
    ]);
    expect(live.topQuestions.map((t) => t.topic)).toContain('deliver pune quickly');
    expect(live.telegramConsent).toEqual({ asked: 2, agreed: 2 });

    // Rolled up (as tomorrow night would), the same week reads the same.
    const rolled = await rollupAccount(h.db, shop.tenantId, tomorrow());
    expect(rolled?.facts).toBe(2);
    const fromTable = await insightsFor(h.db, shop.tenantId, { days: 7 }, tomorrow());
    expect(fromTable.totals).toEqual(live.totals);
    // A second run changes nothing (it redoes only the last day).
    await rollupAccount(h.db, shop.tenantId, tomorrow());
    expect((await insightsFor(h.db, shop.tenantId, { days: 7 }, tomorrow())).totals).toEqual(
      live.totals,
    );
  });

  it("doesn't count the team's test chats", async () => {
    const shop = await h.business('Test Chat Shop');
    await shop.query(async (tx) => {
      const channel = await webChat.ensureWebChannel(tx, shop.tenantId, shop.replyoBotId);
      const [contact] = await tx
        .insert(schema.contacts)
        .values({
          tenantId: shop.tenantId,
          channelId: channel.id,
          externalId: `test:${randomBytes(8).toString('hex')}`,
        })
        .returning();
      const [conversation] = await tx
        .insert(schema.conversations)
        .values({
          tenantId: shop.tenantId,
          channelId: channel.id,
          botId: shop.replyoBotId,
          contactId: contact!.id,
          externalChatId: contact!.externalId,
        })
        .returning();
      await tx.insert(messages).values({
        tenantId: shop.tenantId,
        conversationId: conversation!.id,
        channelId: channel.id,
        direction: 'inbound',
        author: 'customer',
        text: 'testing',
        status: 'received',
      });
    });
    expect((await insightsFor(h.db, shop.tenantId, { days: 7 })).totals.conversations).toBe(0);
  });
});

describe('costs (D-113)', () => {
  let shop: WhatsAppTestBusiness;
  const RATE_DAY = '2001-01-01';
  beforeAll(async () => {
    shop = await h.whatsappBusiness('Rupee Shop');
    await ops.query(
      `INSERT INTO wa_rates (market, category, inr_per_message, effective_from, source)
       VALUES ('IN', 'service', 0.25, $1, 'test rate')`,
      [RATE_DAY],
    );
  });
  afterAll(() => ops.query('DELETE FROM wa_rates WHERE effective_from = $1', [RATE_DAY]));

  const receipt = (wamid: string, pricing: Record<string, unknown>) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '15550001111',
                phone_number_id: shop.phoneNumberId,
              },
              statuses: [
                {
                  id: wamid,
                  status: 'delivered',
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  recipient_id: '919800000001',
                  pricing,
                },
              ],
            },
          },
        ],
      },
    ],
  });

  it("price WhatsApp's charged messages from the dated list, as Meta reported each one", async () => {
    const wamids: string[] = [];
    for (const n of [1, 2, 3]) {
      const result = await shop.receive({ from: `9198000000${10 + n}`, text: 'hello there' });
      const [row] = await shop.query((tx) =>
        tx.select().from(messages).where(eq(messages.id, result.ai[0]!.sends[0]!)),
      );
      wamids.push(row!.providerMessageId!);
    }
    const free = {
      billable: false,
      pricing_model: 'PMP',
      category: 'service',
      type: 'free_customer_service',
      subtype: 'free_tier',
    };
    const charged = { billable: true, pricing_model: 'PMP', category: 'service', type: 'regular' };
    await shop.receivePayload(receipt(wamids[0]!, free));
    await shop.receivePayload(receipt(wamids[1]!, charged));
    await shop.receivePayload(receipt(wamids[2]!, { ...charged, category: 'marketing' }));

    const report = await costRows(h.db, shop.tenantId, { days: 7 });
    const wa = report.rows.filter((r) => r.channelType === 'whatsapp');
    const sum = (key: 'waMessages' | 'waCharged' | 'waFreeTier' | 'waInr' | 'waUnrated') =>
      wa.reduce((total, r) => total + r[key], 0);
    // Six went out (each first reply comes with the notice); Meta reported on three so far.
    expect(sum('waMessages')).toBe(6);
    expect(sum('waFreeTier')).toBe(1);
    expect(sum('waCharged')).toBe(2);
    // ₹0.25 for the charged service message; the marketing one has no rate here: counted, not guessed.
    expect(sum('waInr')).toBeCloseTo(0.25, 4);
    expect(sum('waUnrated')).toBe(1);
    // And the AI's share of the same chats, under the same app.
    expect(wa.some((r) => r.aiCalls > 0)).toBe(true);

    const before = report.rows.map((r) => ({ ...r }));
    await rollupAccount(h.db, shop.tenantId, tomorrow());
    const after = await costRows(h.db, shop.tenantId, { days: 7 }, tomorrow());
    const byKey = (rows: typeof before) =>
      Object.fromEntries(rows.map((r) => [`${r.day}|${r.botId}|${r.channelType}`, r]));
    expect(byKey(after.rows)).toEqual(byKey(before));
  });
});

describe('usage emails (D-113)', () => {
  it("go at 80 % and 100 % of a bot's daily budget, once each", async () => {
    const shop = await h.business('Budget Shop');
    const { rows } = await app.query<{ id: string; email: string }>(
      'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id, email',
      ['Owner', `budget-${randomBytes(4).toString('hex')}@example.com`],
    );
    await shop.query((tx) => addMember(tx, shop.tenantId, rows[0]!.id, 'owner'));
    // The consent step opens the chat without any AI spend of its own.
    await consented(shop);
    const [conversation] = await shop.query((tx) =>
      tx.select({ id: schema.conversations.id }).from(schema.conversations).limit(1),
    );
    await shop.query((tx) =>
      tx.update(bots).set({ dailyBudgetMicroUsd: 1_000 }).where(eq(bots.id, shop.replyoBotId)),
    );
    const spend = (micro: number) =>
      shop.query((tx) =>
        tx.insert(llmRuns).values({
          tenantId: shop.tenantId,
          botId: shop.replyoBotId,
          conversationId: conversation!.id,
          purpose: 'reply',
          provider: 'openai',
          model: 'gpt-5-mini',
          costMicroUsd: micro,
          latencyMs: 1,
          outcome: 'replied',
        }),
      );
    const mailer = createMemoryMailer();
    await spend(850);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(1);
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "Budget Shop has used 80% of today's AI budget",
    ]);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(0);
    await spend(200);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(1);
    expect(mailer.sent.at(-1)?.subject).toBe("Budget Shop has used today's AI budget");
    expect(mailer.sent.at(-1)?.to).toBe(rows[0]!.email);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(0);
  });
});

describe('👍/👎 (D-112)', () => {
  it("rate only the AI's answers, in the visitor's own chat; rating again replaces it", async () => {
    const shop = await h.business('Rating Shop');
    const person = await consented(shop);
    const result = await shop.receive(textUpdate('What are your hours today?', person));
    const answerId = result.ai[0]!.sends[0]!;
    const [answer] = await shop.query((tx) =>
      tx.select().from(messages).where(eq(messages.id, answerId)),
    );
    const [notice] = await shop.query((tx) =>
      tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.purpose, 'compliance'))
        .limit(1),
    );
    const rate = (
      messageId: string,
      rating: 'up' | 'down' | null,
      conversationId = answer!.conversationId,
    ) => webChat.rateWebAnswer(h.db, shop.tenantId, { conversationId, messageId, rating });
    expect(await rate(answerId, 'up')).toBe(true);
    expect(await rate(answerId, 'down')).toBe(true);
    if (notice) expect(await rate(notice.id, 'up')).toBe(false);
    expect(await rate(answerId, 'up', '00000000-0000-7000-8000-000000000000')).toBe(false);
    const ratings = await shop.query((tx) => tx.select().from(schema.messageFeedback));
    expect(ratings.map((r) => r.rating)).toEqual(['down']);
    expect(await rate(answerId, null)).toBe(true);
    expect(await shop.query((tx) => tx.select().from(schema.messageFeedback))).toEqual([]);
  });
});
