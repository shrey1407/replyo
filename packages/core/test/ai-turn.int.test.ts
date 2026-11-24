/**
 * The AI turn (ARCHITECTURE §4.3 and §6, D-007, D-038): debounce, lease, gate checks, the
 * model call, check-before-send, and what gets saved — against real Postgres, with the mock LLM.
 */
import { MockLlmProvider } from '@replyo/llm';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
    tx.update(schema.tenants).set({
      settings: {
        description: 'Cotton kurtas for men and women. Delivery across India in 3-5 days.',
        tone: 'warm',
      },
    }),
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
  options: { isLastAttempt?: boolean; llm?: MockLlmProvider; owner?: string } = {},
) =>
  runAiTurn(
    { tenantId: business.tenantId, ...request },
    { ...h.deps, ...(options.llm ? { llm: options.llm } : {}) },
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
    expect(request?.output.name).toBe('support_reply');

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

  it('stops after 15 AI replies in an hour (bot loops, §4.6)', async () => {
    const bot = await consented(shop);
    const request = await arrive(shop, textUpdate('hi again', bot));
    await shop.query(async (tx) => {
      const [conversation] = await tx
        .select()
        .from(schema.conversations)
        .where(eq(schema.conversations.id, request.conversationId));
      await tx.insert(schema.messages).values(
        Array.from({ length: 15 }, () => ({
          tenantId: shop.tenantId,
          conversationId: conversation!.id,
          channelId: shop.channelId,
          direction: 'outbound' as const,
          author: 'ai' as const,
          text: 'earlier reply',
          status: 'sent' as const,
        })),
      );
    });
    expect(await turn(shop, request)).toMatchObject({ status: 'skipped', reason: 'reply_cap' });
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
  ])('sends the polite fallback when %s', async (_case, makeLlm) => {
    const person = await consented(shop);
    const request = await arrive(shop, textUpdate('anyone there?', person));
    const result = await turn(shop, request, { llm: makeLlm(), isLastAttempt: true });
    expect(result.status).toBe('fallback');
    const [reply] = await shop.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, result.sends[0]!)),
    );
    expect(reply?.text).toBe(texts.aiUnavailable('en', 'Kurta Corner'));
    expect(await aiStateOf(shop, request.messageId)).toBe('failed');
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

  it('clinic rules are added for clinics', async () => {
    const clinic = await h.business('Sunrise Clinic');
    await clinic.query((tx) =>
      tx
        .update(schema.tenants)
        .set({ businessType: 'clinic' })
        .where(eq(schema.tenants.id, clinic.tenantId)),
    );
    const before = h.llm.requests.length;
    await clinic.receive(
      textUpdate('I have a fever, what should I take?', await consented(clinic)),
    );
    expect(h.llm.requests[before]!.system).toContain('never give a diagnosis');
  });
});
