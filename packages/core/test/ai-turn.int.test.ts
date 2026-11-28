/**
 * The AI turn (ARCHITECTURE §4.3 and §6, D-007, D-038): debounce, lease, gate checks, the
 * model call, check-before-send, and what gets saved — against real Postgres, with the mock LLM.
 */
import { MockLlmProvider } from '@replyo/llm';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  AiTurnBusyError,
  processEvent,
  recordTelegramUpdate,
  RetryableAiError,
  runAiTurn,
  texts,
  type AiTurnRequest,
} from '../src/index.js';

let h: Harness;
let shop: TestBusiness;
let personCounter = 820_000_000;
let updateCounter = 900_000;

const newPerson = (languageCode = 'en') => ({ userId: (personCounter += 1), languageCode });

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Kurta Corner');
  await shop.query((tx) =>
    tx
      .update(schema.bots)
      .set({
        description: 'Cotton kurtas for men and women. Delivery across India in 3-5 days.',
        tone: 'warm',
      })
      .where(eq(schema.bots.id, shop.replyoBotId)),
  );
});
afterAll(async () => {
  await h.close();
});

async function consented(business: TestBusiness, person = newPerson()) {
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId));
  const consent = buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!;
  await business.receive(buttonTap(consent, person));
  return person;
}

const sentTo = (business: TestBusiness, person: { userId: number }) =>
  business.sent().filter((s) => String(s.params.chat_id) === String(person.userId));

/** Saves and processes an update without running its AI turn: the test drives the turn. */
async function arrive(business: TestBusiness, update: Record<string, unknown>) {
  const recorded = await recordTelegramUpdate(h.db, {
    tenantId: business.tenantId,
    channelId: business.channelId,
    update: { ...update, update_id: (updateCounter += 1) },
  });
  if (recorded.status === 'malformed') throw new Error('malformed');
  const result = await processEvent(
    { tenantId: business.tenantId, eventId: recorded.eventId },
    h.deps,
  );
  return result.aiTurns[0]!;
}

const turn = (
  business: TestBusiness,
  request: AiTurnRequest,
  options: {
    isLastAttempt?: boolean;
    llm?: MockLlmProvider;
    owner?: string;
    logger?: { warn(obj: object, msg?: string): void };
  } = {},
) =>
  runAiTurn(
    { tenantId: business.tenantId, ...request },
    {
      ...h.deps,
      ...(options.llm ? { llm: options.llm } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    },
    {
      leaseOwner: options.owner ?? `job-${request.messageId}`,
      isLastAttempt: options.isLastAttempt ?? true,
    },
  );

const aiStateOf = async (business: TestBusiness, messageId: string) =>
  (
    await business.query((tx) =>
      tx
        .select({ aiState: schema.messages.aiState })
        .from(schema.messages)
        .where(eq(schema.messages.id, messageId)),
    )
  )[0]?.aiState;

const runsFor = (business: TestBusiness, conversationId: string) =>
  business.query((tx) =>
    tx.select().from(schema.llmRuns).where(eq(schema.llmRuns.conversationId, conversationId)),
  );

const messageText = async (business: TestBusiness, id: string) =>
  (
    await business.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, id)),
    )
  )[0]?.text;

const handoffsOf = (business: TestBusiness, conversationId: string) =>
  business.query((tx) =>
    tx.select().from(schema.handoffs).where(eq(schema.handoffs.conversationId, conversationId)),
  );

/** Model calls this bot made today, as `llm_runs` rows (no conversation unless given). */
const spend = (business: TestBusiness, rows: Partial<typeof schema.llmRuns.$inferInsert>[]) =>
  business.query((tx) =>
    tx.insert(schema.llmRuns).values(
      rows.map((row) => ({
        tenantId: business.tenantId,
        botId: business.replyoBotId,
        purpose: 'reply' as const,
        provider: 'mock',
        model: 'gpt-5-mini',
        latencyMs: 1,
        outcome: 'replied' as const,
        ...row,
      })),
    ),
  );

const setBudget = (business: TestBusiness, microUsd: number) =>
  business.query((tx) =>
    tx
      .update(schema.bots)
      .set({ dailyBudgetMicroUsd: microUsd })
      .where(eq(schema.bots.id, business.replyoBotId)),
  );

const endTrial = (business: TestBusiness) =>
  business.query((tx) =>
    tx
      .update(schema.tenants)
      .set({ billingState: 'trialing', trialEndsAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.tenants.id, business.tenantId)),
  );

/** Fills the last hour of a chat with AI replies, up to the cap (§4.6). */
const fifteenAiReplies = (business: TestBusiness, conversationId: string) =>
  business.query((tx) =>
    tx.insert(schema.messages).values(
      Array.from({ length: 15 }, () => ({
        tenantId: business.tenantId,
        conversationId,
        channelId: business.channelId,
        direction: 'outbound' as const,
        author: 'ai' as const,
        text: 'earlier reply',
        status: 'sent' as const,
      })),
    ),
  );

describe('an AI turn', () => {
  it('answers from the business profile, and records tokens and cost — never text', async () => {
    const asha = await consented(shop);
    const before = h.llm.requests.length;
    const result = await shop.receive(textUpdate('do you deliver to Pune?', asha));

    expect(result.ai[0]?.status).toBe('replied');
    expect(sentTo(shop, asha).at(-1)?.text).toContain('(mock AI)');
    const [request] = h.llm.requests.slice(before);
    expect(request?.system).toContain('Kurta Corner');
    expect(request?.system).toContain('Delivery across India in 3-5 days.');
    expect(request?.output.name).toBe('bot_reply');

    const [run] = await runsFor(shop, result.aiTurns[0]!.conversationId);
    expect(run).toMatchObject({ purpose: 'reply', provider: 'mock', outcome: 'replied' });
    expect(run!.inputTokens).toBeGreaterThan(0);
    expect(run!.costMicroUsd).toBeGreaterThan(0); // priced as gpt-5-mini
    expect(Object.keys(run!)).not.toContain('text');
  });

  it('reads earlier messages as history, with our replies as plain text', async () => {
    const ravi = await consented(shop);
    await shop.receive(textUpdate('hi', ravi));
    const before = h.llm.requests.length;
    await shop.receive(textUpdate('do you have size XL?', ravi));
    const turns = h.llm.requests[before]!.messages;
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user']);
    expect(turns[1]!.content).toContain('(mock AI)');
    expect(turns[1]!.content).not.toContain('&quot;'); // unescaped from Telegram HTML
    expect(turns[2]!.content).toBe('do you have size XL?');
  });

  it('stays quiet after "ok 👍" (no billable reply)', async () => {
    const meera = await consented(shop);
    const sent = sentTo(shop, meera).length;
    const result = await shop.receive(textUpdate('ok 👍', meera));
    expect(result.ai[0]?.status).toBe('no_reply');
    expect(sentTo(shop, meera)).toHaveLength(sent);
    expect(await aiStateOf(shop, result.aiTurns[0]!.messageId)).toBe('skipped');
  });

  it('hands over to a person when asked, and stays quiet afterwards (D-017)', async () => {
    const kabir = await consented(shop);
    const result = await shop.receive(textUpdate('I want to talk to a real person', kabir));
    expect(result.ai[0]?.status).toBe('handoff');
    expect(sentTo(shop, kabir).at(-1)?.text).toBe(texts.handoffText('en', 'Kurta Corner'));
    const [conversation] = await shop.query((tx) =>
      tx
        .select()
        .from(schema.conversations)
        .where(eq(schema.conversations.id, result.aiTurns[0]!.conversationId)),
    );
    expect(conversation?.mode).toBe('human');

    const before = h.llm.requests.length;
    const later = await shop.receive(textUpdate('hello?', kabir));
    expect(later.aiTurns).toEqual([]); // human mode: nothing is sent to the AI
    expect(h.llm.requests).toHaveLength(before);
  });

  it('never sends card numbers, OTPs, Aadhaar or PAN to the model', async () => {
    const neha = await consented(shop);
    const before = h.llm.requests.length;
    await shop.receive(
      textUpdate('card 4111 1111 1111 1111, otp is 482913, PAN ABCPE1234F, order 1042', neha),
    );
    const content = h.llm.requests[before]!.messages.at(-1)!.content;
    expect(content).not.toMatch(/4111|482913|ABCPE1234F/);
    expect(content).toContain('order 1042'); // order numbers survive
    expect(content.match(/\[redacted\]/g)).toHaveLength(3);
  });

  it("escapes the model's text for Telegram HTML", async () => {
    const llm = new MockLlmProvider({
      respond: () => ({
        reply: 'Kurtas under ₹500 & <b>free</b> delivery',
        no_reply: false,
        needs_human: false,
      }),
    });
    const tara = await consented(shop);
    const request = await arrive(shop, textUpdate('cheap kurtas?', tara));
    const result = await turn(shop, request, { llm });
    const [reply] = await shop.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, result.sends[0]!)),
    );
    expect(reply?.text).toBe('Kurtas under ₹500 &amp; &lt;b&gt;free&lt;/b&gt; delivery');
    expect(reply?.author).toBe('ai');
  });
});

describe('debounce, lease and check-before-send (D-007)', () => {
  it("answers a burst once: the older messages' jobs step aside", async () => {
    const dev = await consented(shop);
    const first = await arrive(shop, textUpdate('hi', dev));
    const second = await arrive(shop, textUpdate('price of the blue kurta?', dev));

    expect((await turn(shop, first)).status).toBe('superseded');
    const before = h.llm.requests.length;
    const result = await turn(shop, second);
    expect(result.status).toBe('replied');
    expect(h.llm.requests.slice(before)).toHaveLength(1);
    expect(h.llm.requests[before]!.messages.at(-1)!.content).toBe('hi\nprice of the blue kurta?');
    expect(await aiStateOf(shop, first.messageId)).toBe('answered');
    expect((await turn(shop, first)).status).toBe('nothing_to_do'); // a late duplicate job
  });

  it('waits while another turn holds the conversation', async () => {
    const isha = await consented(shop);
    const request = await arrive(shop, textUpdate('hello', isha));
    await shop.query((tx) =>
      tx
        .update(schema.conversations)
        .set({ aiLeaseOwner: 'someone-else', aiLeaseExpiresAt: new Date(Date.now() + 60_000) })
        .where(eq(schema.conversations.id, request.conversationId)),
    );
    await expect(turn(shop, request)).rejects.toBeInstanceOf(AiTurnBusyError);

    // An expired lease (its worker died) is simply taken over.
    await shop.query((tx) =>
      tx
        .update(schema.conversations)
        .set({ aiLeaseExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(schema.conversations.id, request.conversationId)),
    );
    expect((await turn(shop, request)).status).toBe('replied');
  });

  it('discards a draft when the customer writes again meanwhile; the newer job answers all', async () => {
    const om = await consented(shop);
    const slow = new MockLlmProvider({ latencyMs: 300 });
    const first = await arrive(shop, textUpdate('is it cotton?', om));
    const running = turn(shop, first, { llm: slow });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await arrive(shop, textUpdate('and the price?', om));

    expect((await running).status).toBe('discarded');
    expect(await aiStateOf(shop, first.messageId)).toBe('pending');
    const result = await turn(shop, second);
    expect(result.status).toBe('replied');
    expect(h.llm.requests.at(-1)!.messages.at(-1)!.content).toBe('is it cotton?\nand the price?');
  });

  it('discards a draft when a person takes over meanwhile', async () => {
    const lila = await consented(shop);
    const slow = new MockLlmProvider({ latencyMs: 300 });
    const request = await arrive(shop, textUpdate('where is my parcel?', lila));
    const running = turn(shop, request, { llm: slow });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await shop.query((tx) =>
      tx
        .update(schema.conversations)
        .set({ mode: 'human' })
        .where(eq(schema.conversations.id, request.conversationId)),
    );
    const result = await running;
    expect(result).toMatchObject({ status: 'discarded', reason: 'human_took_over', sends: [] });
    expect(await aiStateOf(shop, request.messageId)).toBe('skipped');
  });

  it('stops after 15 AI replies in an hour (bot loops, §4.6), handing the chat to a person', async () => {
    const bot = await consented(shop);
    const request = await arrive(shop, textUpdate('hi again', bot));
    await fifteenAiReplies(shop, request.conversationId);
    const before = h.llm.requests.length;
    const result = await turn(shop, request);
    expect(result).toMatchObject({ status: 'handoff', reason: 'reply_cap' });
    expect(h.llm.requests).toHaveLength(before);
    expect(await messageText(shop, result.sends[0]!)).toBe(texts.handoffText('en', 'Kurta Corner'));
    // It reaches the inbox, saying why.
    expect(await handoffsOf(shop, request.conversationId)).toEqual([
      expect.objectContaining({
        reason: 'ai',
        note: expect.stringContaining('15 replies') as unknown,
      }),
    ]);
  });
});

describe('when the model fails (§4.8)', () => {
  it('retries an outage, releasing the lease and keeping the message pending', async () => {
    const sam = await consented(shop);
    const flaky = new MockLlmProvider();
    flaky.failNext('server');
    const request = await arrive(shop, textUpdate('hello', sam));

    await expect(turn(shop, request, { llm: flaky, isLastAttempt: false })).rejects.toBeInstanceOf(
      RetryableAiError,
    );
    expect(await aiStateOf(shop, request.messageId)).toBe('pending');
    const [conversation] = await shop.query((tx) =>
      tx
        .select()
        .from(schema.conversations)
        .where(eq(schema.conversations.id, request.conversationId)),
    );
    expect(conversation?.aiLeaseOwner).toBeNull();

    expect((await turn(shop, request, { llm: flaky, isLastAttempt: false })).status).toBe(
      'replied',
    );
    const runs = await runsFor(shop, request.conversationId);
    expect(runs.map((r) => r.outcome).sort()).toEqual(['error', 'replied']);
  });

  it.each([
    [
      'the last attempt fails too',
      () => {
        const llm = new MockLlmProvider();
        llm.failNext('timeout');
        return llm;
      },
    ],
    ['the answer is unusable', () => new MockLlmProvider({ respond: () => ({ wrong: 'shape' }) })],
  ])('hands the chat to a person, saying why, when %s', async (_case, makeLlm) => {
    const person = await consented(shop);
    const request = await arrive(shop, textUpdate('anyone there?', person));
    const logger = { warn: vi.fn() };
    const result = await turn(shop, request, { llm: makeLlm(), isLastAttempt: true, logger });
    expect(result).toMatchObject({ status: 'handoff', reason: 'ai' });
    // A promise someone keeps: the chat is in the inbox, with what went wrong.
    expect(await messageText(shop, result.sends[0]!)).toBe(texts.handoffText('en', 'Kurta Corner'));
    const [handoff] = await handoffsOf(shop, request.conversationId);
    expect(handoff).toMatchObject({ reason: 'ai', endedAt: null });
    expect(handoff?.note).toMatch(/^The AI could not answer \((timeout|invalid_output)\)\.$/);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ conversation_id: request.conversationId }),
      'the AI could not answer',
    );
    expect(await aiStateOf(shop, request.messageId)).toBe('answered');
  });

  it('promises no one, on a bot with no person behind it (D-050)', async () => {
    const faq = await h.business('FAQ Corner', { template: 'qa' });
    const person = await consented(faq);
    const request = await arrive(faq, textUpdate('anyone there?', person));
    const llm = new MockLlmProvider();
    llm.failNext('timeout');
    const result = await turn(faq, request, { llm, isLastAttempt: true });
    expect(result).toMatchObject({ status: 'fallback', reason: 'timeout' });
    expect(await messageText(faq, result.sends[0]!)).toBe(
      texts.aiUnavailableNoHandoff('en', 'FAQ Corner', null),
    );
    expect(await handoffsOf(faq, request.conversationId)).toEqual([]);
    expect(await aiStateOf(faq, request.messageId)).toBe('failed');
  });
});

describe('limits never leave a customer in silence (D-111, §4.6)', () => {
  it("the month's AI replies used up: a bot with a person hands the chat to the inbox", async () => {
    const shopUp = await h.business('Plan Shop');
    const person = await consented(shopUp);
    await endTrial(shopUp);
    const result = await shopUp.receive(textUpdate('Still there?', person));
    expect(result.ai[0]).toMatchObject({ status: 'handoff', reason: 'plan_limit' });
    expect(sentTo(shopUp, person).at(-1)?.text).toBe(texts.handoffText('en', 'Plan Shop'));
    expect(await handoffsOf(shopUp, result.aiTurns[0]!.conversationId)).toEqual([
      expect.objectContaining({
        reason: 'ai',
        note: expect.stringContaining('used up') as unknown,
      }),
    ]);
  });

  it('a bot without a person says so once, not once per message', async () => {
    const faq = await h.business('Quiet FAQ', {
      template: 'qa',
      fallbackContact: 'hi@faq.example',
    });
    const person = await consented(faq);
    await endTrial(faq);
    const first = await faq.receive(textUpdate('Still there?', person));
    expect(first.ai[0]).toMatchObject({ status: 'skipped', reason: 'plan_limit' });
    expect(sentTo(faq, person).at(-1)?.text).toBe(
      texts.aiUnavailableNoHandoff('en', 'Quiet FAQ', 'hi@faq.example', false),
    );
    const told = sentTo(faq, person).length;
    const second = await faq.receive(textUpdate('Hello??', person));
    expect(second.ai[0]).toMatchObject({ status: 'skipped', reason: 'plan_limit', sends: [] });
    expect(sentTo(faq, person)).toHaveLength(told);

    // The hourly reply cap: one notice an hour, saying to ask again later.
    const other = await consented(faq);
    await faq.query((tx) =>
      tx
        .update(schema.tenants)
        .set({ trialEndsAt: new Date(Date.now() + 86_400_000) })
        .where(eq(schema.tenants.id, faq.tenantId)),
    );
    const capped = await arrive(faq, textUpdate('one more', other));
    await fifteenAiReplies(faq, capped.conversationId);
    const once = await turn(faq, capped);
    expect(once).toMatchObject({ status: 'skipped', reason: 'reply_cap' });
    expect(await messageText(faq, once.sends[0]!)).toBe(
      texts.aiUnavailableNoHandoff('en', 'Quiet FAQ', 'hi@faq.example'),
    );
    const again = await arrive(faq, textUpdate('and another', other));
    expect(await turn(faq, again)).toMatchObject({ status: 'skipped', sends: [] });
  });
});

describe("the bot's daily AI budget (ARCHITECTURE §12)", () => {
  it("isn't given back when a customer's data is erased (their calls lose the chat)", async () => {
    const budgetShop = await h.business('Budget Shop');
    await setBudget(budgetShop, 1_000);
    // Erasure keeps the calls but unlinks them from the chat (conversation_id NULL).
    await spend(budgetShop, [{ costMicroUsd: 1_000 }]);
    const person = await consented(budgetShop);
    const result = await budgetShop.receive(textUpdate('what are your prices?', person));
    expect(result.ai[0]).toMatchObject({ status: 'handoff', reason: 'budget' });
  });

  it("counts a model with no price at a high one; reading content in doesn't count", async () => {
    const pricey = await h.business('Unpriced Shop');
    await setBudget(pricey, 3_000);
    // Reading the bot's content in: never stops the bot, whatever it cost.
    await spend(pricey, [{ purpose: 'embed', costMicroUsd: 50_000_000 }]);
    const person = await consented(pricey);
    expect((await pricey.receive(textUpdate('hi there', person))).ai[0]?.status).toBe('replied');

    // 2,000 input tokens of an unknown model: unpriced, but $0.005 at $2.50/M, over $0.003.
    await spend(pricey, [{ model: 'some-new-model', costMicroUsd: null, inputTokens: 2_000 }]);
    const later = await pricey.receive(textUpdate('and delivery?', person));
    expect(later.ai[0]).toMatchObject({ status: 'handoff', reason: 'budget' });
  });
});

describe('what never reaches the AI', () => {
  it("a customer who hasn't agreed yet (D-037)", async () => {
    const before = h.llm.requests.length;
    const result = await shop.receive(textUpdate('hi', newPerson()));
    expect(result.aiTurns).toEqual([]);
    expect(h.llm.requests).toHaveLength(before);
  });

  it('a voice note or photo without text: a polite "please type it" instead (D-028)', async () => {
    const zara = await consented(shop);
    const before = h.llm.requests.length;
    const voice = { ...textUpdate('', zara) } as { message: Record<string, unknown> };
    delete voice.message.text;
    voice.message.voice = { file_id: 'v1', file_unique_id: 'u1', duration: 3 };
    const result = await shop.receive(voice);
    expect(result.aiTurns).toEqual([]);
    expect(h.llm.requests).toHaveLength(before);
    expect(sentTo(shop, zara).at(-1)?.text).toBe(texts.mediaFallback('en', 'Kurta Corner'));
  });

  it('health-topics rules are added when the bot has them switched on', async () => {
    const clinic = await h.business('Sunrise Clinic', { template: 'qa', healthTopics: true });
    const before = h.llm.requests.length;
    await clinic.receive(
      textUpdate('I have a fever, what should I take?', await consented(clinic)),
    );
    const system = h.llm.requests[before]!.system;
    expect(system).toContain('never give a diagnosis');
    // The AI raises the flag; it isn't told to write "call 112" itself, which a handover's
    // fixed text used to replace (D-120).
    expect(system).toContain('In an emergency, set emergency to true');
    expect(system).not.toContain('tell them to call 112');
  });
});
