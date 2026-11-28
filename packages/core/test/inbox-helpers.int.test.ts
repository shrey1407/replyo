/**
 * The inbox's two helpers, through the real pipeline on the fake Telegram and the mock AI.
 * Saved replies: an account's own (RLS), written by its owners and admins, audited by name, never
 * by text. AI drafts: written from the bot's content and the chat so far, sent by nobody, with no
 * tools; they count against the bot's daily budget but not the plan's AI replies; and how much a
 * person changed one is kept on their reply as a number, never the draft.
 */
import { defaultMockReply, MockLlmProvider, type LlmRequest } from '@replyo/llm';
import { uuidv7 } from '@replyo/shared';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  addMember,
  addTextSource,
  changeRatio,
  createSavedReply,
  deleteSavedReply,
  draftReply,
  ingestSource,
  insightsFor,
  listAudit,
  listSavedReplies,
  replyAsAgent,
  sendOutboundMessage,
  texts,
  updateSavedReply,
  usageIn,
} from '../src/index.js';
import { pgErrorCode, withTenant } from '../../db/src/index.js';

let h: Harness;
let personCounter = 880_000_000 + Math.floor(Math.random() * 1_000_000);
const newPerson = () => ({ userId: (personCounter += 1), languageCode: 'en' });
type Person = ReturnType<typeof newPerson>;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

async function teammate(tenantId: string, name: string, role: 'owner' | 'admin' | 'agent') {
  const [user] = await h.db
    .insert(schema.authUsers)
    .values({ name, email: `${uuidv7()}@team.example` })
    .returning();
  await withTenant(h.db, tenantId, (tx) => addMember(tx, tenantId, user!.id, role));
  return user!.id;
}

/** A Telegram customer who agreed to the AI and then asked for a person (/human). */
async function handedOver(business: TestBusiness) {
  const person = newPerson();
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
  await business.receive(textUpdate('/human', person));
  const [chat] = await business.query((tx) =>
    tx
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId))
      .where(eq(schema.contacts.externalId, String(person.userId))),
  );
  return { person, conversationId: chat!.id };
}

/** The customer writes while the team has the chat: saved, and the AI stays quiet. */
async function customerWrites(business: TestBusiness, person: Person, text: string) {
  const result = await business.receive(textUpdate(text, person));
  expect(result.ai).toEqual([]);
}

const runsOf = (business: TestBusiness, conversationId: string) =>
  business.query((tx) =>
    tx
      .select()
      .from(schema.llmRuns)
      .where(eq(schema.llmRuns.conversationId, conversationId))
      .orderBy(schema.llmRuns.createdAt),
  );

const outboundOf = (business: TestBusiness, conversationId: string) =>
  business.query((tx) =>
    tx
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.conversationId, conversationId),
          eq(schema.messages.direction, 'outbound'),
        ),
      )
      .orderBy(schema.messages.createdAt),
  );

describe('saved replies', () => {
  it('are written once, named by a shortcut, and audited by name, never by text', async () => {
    const shop = await h.business('Saved Shop');
    const olga = await teammate(shop.tenantId, 'Olga', 'owner');

    const refund = await createSavedReply(h.db, shop.tenantId, {
      userId: olga,
      reply: { shortcut: ' /Refund ', body: 'Refunds take 5 to 7 days.\r\nThanks for waiting!' },
    });
    expect(refund).toMatchObject({
      shortcut: 'refund',
      body: 'Refunds take 5 to 7 days.\nThanks for waiting!',
      updatedBy: { id: olga, name: 'Olga' },
    });
    await createSavedReply(h.db, shop.tenantId, {
      userId: olga,
      reply: { shortcut: 'hours', body: 'We are open 10 to 7, Monday to Saturday.' },
    });
    expect((await listSavedReplies(h.db, shop.tenantId)).map((r) => r.shortcut)).toEqual([
      'hours',
      'refund',
    ]);

    // One of each shortcut per account; and only what the form offers, checked.
    await expect(
      createSavedReply(h.db, shop.tenantId, {
        userId: olga,
        reply: { shortcut: 'REFUND', body: 'Another one' },
      }),
    ).rejects.toMatchObject({
      code: 'shortcut_taken',
      message: expect.stringContaining('/refund') as unknown,
    });
    for (const reply of [
      { shortcut: 'two words', body: 'x' },
      { shortcut: '-dash', body: 'x' },
      { shortcut: 'a'.repeat(31), body: 'x' },
      { shortcut: 'ok', body: '   ' },
      { shortcut: 'ok', body: 'x'.repeat(2_001) },
      { shortcut: 'ok', body: 'x', tenantId: uuidv7() },
    ]) {
      await expect(
        createSavedReply(h.db, shop.tenantId, { userId: olga, reply }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }

    const changed = await updateSavedReply(h.db, shop.tenantId, {
      userId: olga,
      id: refund.id,
      change: { body: 'Refunds take a week.' },
    });
    expect(changed).toMatchObject({ shortcut: 'refund', body: 'Refunds take a week.' });
    await expect(
      updateSavedReply(h.db, shop.tenantId, {
        userId: olga,
        id: refund.id,
        change: { shortcut: 'hours' },
      }),
    ).rejects.toMatchObject({ code: 'shortcut_taken' });
    await expect(
      updateSavedReply(h.db, shop.tenantId, { userId: olga, id: refund.id, change: {} }),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    const hours = (await listSavedReplies(h.db, shop.tenantId)).find((r) => r.shortcut === 'hours');
    await deleteSavedReply(h.db, shop.tenantId, { userId: olga, id: hours!.id });
    await expect(
      deleteSavedReply(h.db, shop.tenantId, { userId: olga, id: hours!.id }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect((await listSavedReplies(h.db, shop.tenantId)).map((r) => r.shortcut)).toEqual([
      'refund',
    ]);

    const audit = (await listAudit(h.db, shop.tenantId)).filter((e) =>
      e.action.startsWith('saved_reply.'),
    );
    expect(audit.map((e) => [e.action, e.details])).toEqual([
      ['saved_reply.deleted', { shortcut: 'hours' }],
      ['saved_reply.updated', { shortcut: 'refund', fields: ['body'] }],
      ['saved_reply.created', { shortcut: 'hours' }],
      ['saved_reply.created', { shortcut: 'refund' }],
    ]);
    expect(audit.every((e) => e.actor?.userId === olga)).toBe(true);
    expect(JSON.stringify(audit)).not.toMatch(/Refunds take|open 10 to 7/);
  });

  it("are each account's own: another account can't see, change or delete them (RLS)", async () => {
    const shop = await h.business('Mine Shop');
    const other = await h.business('Theirs Shop');
    const owner = await teammate(shop.tenantId, 'Mina', 'owner');
    const stranger = await teammate(other.tenantId, 'Sam', 'owner');
    const mine = await createSavedReply(h.db, shop.tenantId, {
      userId: owner,
      reply: { shortcut: 'welcome', body: 'Welcome to Mine Shop!' },
    });

    expect(await listSavedReplies(h.db, other.tenantId)).toEqual([]);
    await expect(
      updateSavedReply(h.db, other.tenantId, {
        userId: stranger,
        id: mine.id,
        change: { body: 'Hijacked' },
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      deleteSavedReply(h.db, other.tenantId, { userId: stranger, id: mine.id }),
    ).rejects.toMatchObject({ code: 'not_found' });
    // Even a query that forgets to filter sees only its own account's rows.
    expect(await other.query((tx) => tx.select().from(schema.savedReplies))).toEqual([]);
    const refused = await other
      .query((tx) =>
        tx
          .insert(schema.savedReplies)
          .values({ tenantId: shop.tenantId, shortcut: 'sneaky', body: 'x' }),
      )
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(pgErrorCode(refused)).toBe('42501'); // new row violates row-level security policy
    // The same shortcut is free in another account.
    await createSavedReply(h.db, other.tenantId, {
      userId: stranger,
      reply: { shortcut: 'welcome', body: 'Welcome to Theirs Shop!' },
    });
    expect((await listSavedReplies(h.db, shop.tenantId)).map((r) => r.body)).toEqual([
      'Welcome to Mine Shop!',
    ]);
  });
});

describe('AI drafts', () => {
  let shop: TestBusiness;
  let agent: string;

  beforeAll(async () => {
    shop = await h.business('Draft Shop');
    agent = await teammate(shop.tenantId, 'Ravi', 'agent');
    const source = await addTextSource(h.db, shop.tenantId, shop.replyoBotId, {
      title: 'Refunds',
      text: 'Refunds take 5 to 7 working days after we receive the item back. We refund to the card you paid with.',
    });
    expect(
      (await ingestSource(h.deps, { tenantId: shop.tenantId, sourceId: source.id })).status,
    ).toBe('ready');
  });

  it('writes a reply from the content and the chat, sends nothing and offers no tools', async () => {
    const { person, conversationId } = await handedOver(shop);
    await customerWrites(shop, person, 'How long do refunds take?');
    const sentBefore = shop.sent().length;
    const outboundBefore = (await outboundOf(shop, conversationId)).length;
    const usageBefore = await shop.query((tx) => usageIn(tx));
    const asked = h.llm.requests.length;

    // The harness's dependencies carry the bot's tools: the draft must leave them behind.
    expect(h.deps.tools).toBeDefined();
    const draft = await draftReply(h.deps, shop.tenantId, { conversationId });
    expect(draft.text).toContain('Refunds take 5 to 7 working days');
    expect(draft.text).not.toMatch(/<[a-z]/i);
    expect(draft.sources).toEqual([{ title: 'Refunds' }]);
    expect(draft.notSure).toBe(false);

    const requests: LlmRequest[] = h.llm.requests.slice(asked);
    expect(requests.map((r) => r.output.name)).toEqual(['understand', 'bot_reply']);
    expect(requests.every((r) => r.tools === undefined && r.toolChoice === undefined)).toBe(true);
    expect(requests[1]!.system).toContain('Your reply is a draft for them');
    // The chat so far reached the AI, the question last.
    expect(requests[1]!.messages.at(-1)).toEqual({
      role: 'user',
      content: 'How long do refunds take?',
    });

    // Recorded as model calls, the answer's as a draft; nobody got anything.
    const runs = await runsOf(shop, conversationId);
    const draftRun = runs.find((r) => r.id === draft.id);
    expect(draftRun).toMatchObject({
      purpose: 'draft',
      outcome: 'no_reply',
      botId: shop.replyoBotId,
    });
    expect(draftRun!.chunkIds.length).toBeGreaterThan(0);
    expect(
      runs
        .filter((r) => r.createdAt >= draftRun!.createdAt)
        .map((r) => r.purpose)
        .sort(),
    ).toEqual(['draft', 'embed', 'understand']);
    expect(shop.sent()).toHaveLength(sentBefore);
    expect(await outboundOf(shop, conversationId)).toHaveLength(outboundBefore);
    // Not one of the plan's AI replies (D-111).
    expect((await shop.query((tx) => usageIn(tx))).aiReplies).toBe(usageBefore.aiReplies);

    // Sent with a change: the reply keeps how much, and the draft's ID — not its text.
    const text = 'Hi! Refunds take about a week once the item is back with us.';
    const messageId = await replyAsAgent(h.db, shop.tenantId, {
      conversationId,
      userId: agent,
      text,
      aiDraft: { id: draft.id, text: draft.text },
    });
    await sendOutboundMessage({ tenantId: shop.tenantId, messageId, isLastAttempt: false }, h.deps);
    const [message] = await shop.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, messageId)),
    );
    expect(message!.payload.ai_draft).toEqual({
      id: draft.id,
      changed: changeRatio(draft.text, text),
    });
    expect(changeRatio(draft.text, text)).toBeGreaterThan(0);
    expect(changeRatio(draft.text, text)).toBeLessThan(1);
    expect(JSON.stringify(message!.payload)).not.toContain('mock AI');
    expect(shop.sent().at(-1)?.text).toBe(text);

    // One draft counts once; another chat's draft, or a made-up one, counts not at all — and
    // the reply goes out either way.
    const again = await replyAsAgent(h.db, shop.tenantId, {
      conversationId,
      userId: agent,
      text: draft.text,
      aiDraft: { id: draft.id, text: draft.text },
    });
    const madeUp = await replyAsAgent(h.db, shop.tenantId, {
      conversationId,
      userId: agent,
      text: 'Anything else?',
      aiDraft: { id: uuidv7(), text: 'Anything else?' },
    });
    for (const id of [again, madeUp]) {
      const [row] = await shop.query((tx) =>
        tx.select().from(schema.messages).where(eq(schema.messages.id, id)),
      );
      expect(row!.payload.ai_draft).toBeUndefined();
      expect(row!.status).toBe('queued');
    }

    // Insights: one reply from a draft, and how much it was changed.
    const insights = await insightsFor(h.db, shop.tenantId, { days: 7 });
    expect(insights.aiDrafts).toEqual({ sent: 1, changedAverage: changeRatio(draft.text, text) });
    expect(insights.definitions.aiDrafts).toMatch(/AI draft/);
  });

  it('still writes one when they asked for a person or were upset: they have one now', async () => {
    const { person, conversationId } = await handedOver(shop);
    await customerWrites(shop, person, 'This is useless!!! Get me a real person');
    // The understand step says "wants a person, angry": the AI turn would stop there.
    const llm = new MockLlmProvider({
      respond: (request) =>
        request.output.name === 'understand'
          ? {
              language: 'en',
              intent: 'human_request',
              wants_human: true,
              search_query_en: '',
              topic: 'complaint',
              angry: true,
            }
          : request.output.name === 'bot_reply'
            ? {
                reply: "I'm sorry about this. I'm here now: what went wrong?",
                no_reply: false,
                needs_human: false,
                not_sure: false,
                sources: [],
              }
            : defaultMockReply(request),
    });
    const draft = await draftReply({ ...h.deps, llm }, shop.tenantId, { conversationId });
    expect(draft.text).toBe("I'm sorry about this. I'm here now: what went wrong?");
    expect(llm.requests.map((r) => r.output.name)).toEqual(['understand', 'bot_reply']);
    // A draft has no one to hand the chat to: the prompt doesn't offer one.
    expect(llm.requests[1]!.system).not.toContain('offer to connect them with a person');
  });

  it('starts with the 112 line when someone may be in danger, like every bot message (D-120)', async () => {
    const { person, conversationId } = await handedOver(shop);
    await customerWrites(shop, person, "My father fainted and isn't waking up!");
    // The default mock flags it and writes nothing more, as a real model told of the line does.
    const draft = await draftReply(h.deps, shop.tenantId, { conversationId });
    expect(draft.text).toBe(texts.emergencyLine('en'));
  });

  it('says why when there is no draft: nothing new, nothing written, the AI down', async () => {
    const { person, conversationId } = await handedOver(shop);
    // Only "/human" so far, a command: nothing a draft could answer.
    await expect(draftReply(h.deps, shop.tenantId, { conversationId })).rejects.toMatchObject({
      code: 'nothing_to_answer',
    });

    // The mock writes nothing for "thanks": the call is recorded, and the person is told.
    await customerWrites(shop, person, 'thanks');
    await expect(draftReply(h.deps, shop.tenantId, { conversationId })).rejects.toMatchObject({
      code: 'no_draft',
    });
    expect((await runsOf(shop, conversationId)).map((r) => r.purpose)).toContain('draft');

    const down = new MockLlmProvider();
    down.failNext('server', 5);
    await customerWrites(shop, person, 'Do you ship to Pune?');
    await expect(
      draftReply({ ...h.deps, llm: down }, shop.tenantId, { conversationId }),
    ).rejects.toMatchObject({ code: 'ai_unavailable' });
    const failed = (await runsOf(shop, conversationId)).filter((r) => r.outcome === 'error');
    expect(failed.map((r) => r.purpose)).toContain('draft');

    // After the team's reply went out, there is nothing new to answer again.
    const messageId = await replyAsAgent(h.db, shop.tenantId, {
      conversationId,
      userId: agent,
      text: 'Yes, we ship to Pune in 3 days.',
    });
    await sendOutboundMessage({ tenantId: shop.tenantId, messageId, isLastAttempt: false }, h.deps);
    await expect(draftReply(h.deps, shop.tenantId, { conversationId })).rejects.toMatchObject({
      code: 'nothing_to_answer',
    });
  });

  it("stops at the bot's daily AI budget, and without a plan", async () => {
    const budgeted = await h.business('Budget Shop');
    const { person, conversationId } = await handedOver(budgeted);
    await customerWrites(budgeted, person, 'Is the blue kurta in stock?');
    await budgeted.query((tx) =>
      tx
        .update(schema.bots)
        .set({ dailyBudgetMicroUsd: 0 })
        .where(eq(schema.bots.id, budgeted.replyoBotId)),
    );
    const asked = h.llm.requests.length;
    const runs = (await runsOf(budgeted, conversationId)).length;
    await expect(draftReply(h.deps, budgeted.tenantId, { conversationId })).rejects.toMatchObject({
      code: 'over_budget',
      message: expect.stringContaining('midnight') as unknown,
    });
    expect(h.llm.requests).toHaveLength(asked);
    expect(await runsOf(budgeted, conversationId)).toHaveLength(runs);

    // A budget left: a draft. Its calls count against the budget like any other.
    await budgeted.query((tx) =>
      tx
        .update(schema.bots)
        .set({ dailyBudgetMicroUsd: 2_000_000 })
        .where(eq(schema.bots.id, budgeted.replyoBotId)),
    );
    await expect(draftReply(h.deps, budgeted.tenantId, { conversationId })).resolves.toMatchObject({
      text: expect.stringContaining('(mock AI)') as unknown,
    });

    // The trial over and no plan: no AI, drafts included.
    await budgeted.query((tx) => tx.update(schema.tenants).set({ billingState: 'lapsed' }));
    await expect(draftReply(h.deps, budgeted.tenantId, { conversationId })).rejects.toMatchObject({
      code: 'plan_limit',
    });
  });
});
