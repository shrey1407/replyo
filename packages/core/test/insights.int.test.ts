/**
 * Insights and costs (Phase 6, D-112, D-113): what the numbers count, that the nightly rollup
 * and the live "today" agree, WhatsApp's charges priced from Meta's own word and the dated
 * rupee list, the 80 % / 100 % emails going once, and 👍/👎 only on the AI's answers.
 * Maps to EC-K100 – EC-K106.
 */
import { randomBytes } from 'node:crypto';
import { createPool } from '@replyo/db';
import { and, eq, sql } from 'drizzle-orm';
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
  costsByDay,
  createMemoryMailer,
  insightsFor,
  rollupAccount,
  usageAlertsFor,
  webChat,
} from '../src/index.js';
import { ROLLUP_LOCK } from '../src/insights/rollups.js';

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

  it("rolls up one account at a time, without holding the account's row", async () => {
    const shop = await h.business('Rollup Lock Shop');
    const other = await ops.connect();
    try {
      // Another rollup of this account is under way (it holds the account's rollup lock).
      await other.query('SELECT pg_advisory_lock($1::int, hashtext($2::text))', [
        ROLLUP_LOCK,
        shop.tenantId,
      ]);
      let finished = false;
      const rolled = rollupAccount(h.db, shop.tenantId, tomorrow()).then((result) => {
        finished = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(finished).toBe(false);
      // Meanwhile the account's own row is free: settings, plan checks and webhooks go on.
      await shop.query((tx) =>
        tx
          .update(schema.tenants)
          .set({ name: 'Rollup Lock Shop' })
          .where(sql`true`),
      );
      await other.query('SELECT pg_advisory_unlock($1::int, hashtext($2::text))', [
        ROLLUP_LOCK,
        shop.tenantId,
      ]);
      expect((await rolled)?.until).toBeTypeOf('string');
      expect(finished).toBe(true);
    } finally {
      other.release();
    }
  });

  it("doesn't count the team's test chats: not in conversations, questions, leads or 👍/👎", async () => {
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
        topic: 'delivery time',
      });
      const [answer] = await tx
        .insert(messages)
        .values({
          tenantId: shop.tenantId,
          conversationId: conversation!.id,
          channelId: channel.id,
          direction: 'outbound',
          author: 'ai',
          text: '3-5 days',
          status: 'sent',
        })
        .returning();
      await tx
        .insert(schema.messageFeedback)
        .values({ tenantId: shop.tenantId, messageId: answer!.id, rating: 'up' });
      await tx.insert(schema.leads).values({
        tenantId: shop.tenantId,
        botId: shop.replyoBotId,
        conversationId: conversation!.id,
        contactId: contact!.id,
        status: 'saved',
        name: 'Owner Testing',
        phoneE164: '+919800000099',
        consentVersion: 1,
        consentMessageId: answer!.id,
        consentedAt: new Date(),
      });
    });
    const insights = await insightsFor(h.db, shop.tenantId, { days: 7 });
    expect(insights.totals.conversations).toBe(0);
    expect(insights.topQuestions).toEqual([]);
    expect(insights.leadsPerDay).toEqual([]);
    expect(insights.helpful).toEqual({ up: 0, down: 0 });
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
    const spend = (micro: number, conversationId: string | null = conversation!.id) =>
      shop.query((tx) =>
        tx.insert(llmRuns).values({
          tenantId: shop.tenantId,
          botId: shop.replyoBotId,
          conversationId,
          purpose: 'reply',
          provider: 'openai',
          model: 'gpt-5-mini',
          costMicroUsd: micro,
          latencyMs: 1,
          outcome: 'replied',
        }),
      );
    const usedToday = async () =>
      (await costsByDay(h.db, shop.tenantId)).budgets.find((b) => b.botId === shop.replyoBotId)
        ?.usedTodayMicroUsd;
    const mailer = createMemoryMailer();
    await spend(850);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(1);
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "Budget Shop has used 80% of today's AI budget",
    ]);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(0);
    // The customer's data is erased: their chat goes, its model calls lose their link to it.
    // What the bot spent on them still counts against today's budget, on the Costs page too.
    await shop.query((tx) =>
      tx.delete(schema.conversations).where(eq(schema.conversations.id, conversation!.id)),
    );
    expect(await usedToday()).toBe(850);
    await spend(200, null);
    expect(await usedToday()).toBe(1_050);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(1);
    expect(mailer.sent.at(-1)?.subject).toBe("Budget Shop has used today's AI budget");
    expect(mailer.sent.at(-1)?.to).toBe(rows[0]!.email);
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId)).toBe(0);
  });

  it("go for the plan's AI replies under the month the plan counts them in (UTC)", async () => {
    const shop = await h.business('Month Shop');
    const { rows } = await app.query<{ id: string }>(
      'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id',
      ['Owner', `month-${randomBytes(4).toString('hex')}@example.com`],
    );
    await shop.query((tx) => addMember(tx, shop.tenantId, rows[0]!.id, 'owner'));
    // 400 of the trial's 500 replies sent this month, and 50 reply calls that sent nothing (a
    // tool round, a reply held back): the plan counts the 400, and so do the costs.
    await shop.query((tx) =>
      tx.execute(sql`
        INSERT INTO llm_runs (tenant_id, bot_id, purpose, provider, model, latency_ms, outcome,
                              cost_micro_usd)
        SELECT ${shop.tenantId}::uuid, ${shop.replyoBotId}::uuid, 'reply', 'openai',
               'gpt-5-mini', 1, CASE WHEN n <= 400 THEN 'replied' ELSE 'no_reply' END, 0
          FROM generate_series(1, 450) n`),
    );
    // 03:30 on the 1st in India (the account's time zone) is still the evening before in UTC:
    // the plan's count hasn't started a new month yet, so neither has the email's.
    const today = new Date();
    const now = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) - 2 * 3_600_000);
    const mailer = createMemoryMailer();
    expect(await usageAlertsFor({ db: h.db, mailer }, shop.tenantId, now)).toBe(1);
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      "Month Shop has used 80% of this month's AI replies",
    ]);
    const sent = await shop.query((tx) => tx.select().from(schema.usageAlerts));
    expect(sent.map((a) => [a.kind, a.period, a.threshold])).toEqual([
      ['ai_replies', now.toISOString().slice(0, 7), 80],
    ]);
    const costs = await costRows(h.db, shop.tenantId, { days: 7 });
    expect(costs.rows.reduce((n, r) => n + r.aiReplies, 0)).toBe(400);
    expect(costs.rows.reduce((n, r) => n + r.aiCalls, 0)).toBe(450);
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
    // The consent notice the bot sent in this same chat: outbound, but not an AI answer.
    const [notice] = await shop.query((tx) =>
      tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, answer!.conversationId),
            eq(messages.direction, 'outbound'),
            eq(messages.purpose, 'notice'),
          ),
        )
        .limit(1),
    );
    expect(notice).toBeDefined();
    const rate = (
      messageId: string,
      rating: 'up' | 'down' | null,
      conversationId = answer!.conversationId,
    ) => webChat.rateWebAnswer(h.db, shop.tenantId, { conversationId, messageId, rating });
    expect(await rate(answerId, 'up')).toBe(true);
    expect(await rate(answerId, 'down')).toBe(true);
    expect(await rate(notice!.id, 'up')).toBe(false);
    expect(await rate(answerId, 'up', '00000000-0000-7000-8000-000000000000')).toBe(false);
    const ratings = await shop.query((tx) => tx.select().from(schema.messageFeedback));
    expect(ratings.map((r) => r.rating)).toEqual(['down']);
    expect(await rate(answerId, null)).toBe(true);
    expect(await shop.query((tx) => tx.select().from(schema.messageFeedback))).toEqual([]);
  });
});
