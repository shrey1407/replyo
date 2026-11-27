/**
 * The team inbox through the real pipeline on the fake Telegram (Phase 5's screens on Phase 4's
 * dashboard, D-103, D-104): someone asks for a person, an agent claims the chat and replies,
 * the AI stays quiet, the chat is resolved, and their next message opens it again with the AI.
 * Maps to EC-G01, EC-G02, EC-G05, EC-G100 – EC-G102 and T-103.
 */
import { uuidv7 } from '@replyo/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  addMember,
  addNote,
  assignConversation,
  claimConversation,
  conversationWork,
  handBackToAi,
  InboxError,
  inboxCounts,
  listInbox,
  replyAsAgent,
  replyRule,
  resolveConversation,
  retryFailedMessage,
  sendOutboundMessage,
  WHATSAPP_WINDOW_MS,
} from '../src/index.js';
import { withTenant } from '../../db/src/index.js';

let h: Harness;
let personCounter = 870_000_000 + Math.floor(Math.random() * 1_000_000);
const newPerson = () => ({ userId: (personCounter += 1), languageCode: 'en' });
type Person = ReturnType<typeof newPerson>;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

/** A dashboard user on the account's team. */
async function teammate(tenantId: string, name: string) {
  const [user] = await h.db
    .insert(schema.authUsers)
    .values({ name, email: `${uuidv7()}@team.example` })
    .returning();
  await withTenant(h.db, tenantId, (tx) => addMember(tx, tenantId, user!.id, 'agent'));
  return user!.id;
}

async function consented(business: TestBusiness, person: Person = newPerson()) {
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

const sentTo = (business: TestBusiness, person: Person) =>
  business.sent().filter((s) => String(s.params.chat_id) === String(person.userId));

/** A chat handed to the team: the person typed /human. */
async function handedOver(business: TestBusiness) {
  const person = await consented(business);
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

describe('the team inbox', () => {
  it('claim, reply, the AI stays quiet, resolve, and a new message opens it again', async () => {
    const shop = await h.business('Inbox Shop');
    const ela = await teammate(shop.tenantId, 'Ela');
    const ravi = await teammate(shop.tenantId, 'Ravi');
    const { person: asha, conversationId } = await handedOver(shop);

    const waiting = await listInbox(h.db, shop.tenantId, { userId: ela, filter: 'waiting' });
    expect(waiting).toEqual([
      expect.objectContaining({ conversationId, reason: 'asked', claimedBy: null }),
    ]);
    expect(await inboxCounts(h.db, shop.tenantId, ela)).toEqual({ waiting: 1, mine: 0 });

    // Ela takes it; Ravi is told who has it.
    await claimConversation(h.db, shop.tenantId, { conversationId, userId: ela });
    await expect(
      claimConversation(h.db, shop.tenantId, { conversationId, userId: ravi }),
    ).rejects.toMatchObject({
      code: 'claimed_by_other',
      message: 'Ela is already handling this chat.',
    });
    expect(await inboxCounts(h.db, shop.tenantId, ela)).toEqual({ waiting: 0, mine: 1 });

    // Ela's reply reaches Telegram, as plain text however she typed it.
    const messageId = await replyAsAgent(h.db, shop.tenantId, {
      conversationId,
      userId: ela,
      text: 'Hi Asha, I am Ela <from the team>.',
    });
    await sendOutboundMessage({ tenantId: shop.tenantId, messageId, isLastAttempt: false }, h.deps);
    expect(sentTo(shop, asha).at(-1)?.text).toBe('Hi Asha, I am Ela &lt;from the team&gt;.');

    // While the team has the chat, the AI doesn't answer.
    const before = sentTo(shop, asha).length;
    const result = await shop.receive(textUpdate('thanks! and the size?', asha));
    expect(result.ai).toEqual([]);
    expect(sentTo(shop, asha)).toHaveLength(before);

    await addNote(h.db, shop.tenantId, { conversationId, userId: ela, text: 'Wants size M.' });
    const work = await conversationWork(h.db, shop.tenantId, conversationId);
    expect(work).toMatchObject({
      mode: 'human',
      handoff: { reason: 'asked', claimedBy: { id: ela, name: 'Ela' }, endedAt: null },
      notes: [expect.objectContaining({ text: 'Wants size M.', author: { id: ela, name: 'Ela' } })],
      reply: { allowed: true },
    });

    // Done: resolved, and the AI answers their next message in the same chat.
    await resolveConversation(h.db, shop.tenantId, conversationId, {
      userId: ela,
      canAssign: false,
    });
    expect(await listInbox(h.db, shop.tenantId, { userId: ela, filter: 'done' })).toEqual([
      expect.objectContaining({ conversationId, claimedBy: { id: ela, name: 'Ela' } }),
    ]);
    const again = await shop.receive(textUpdate('one more question', asha));
    expect(again.ai).toEqual([expect.objectContaining({ status: 'replied' })]);
    const [chat] = await shop.query((tx) =>
      tx.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId)),
    );
    expect(chat).toMatchObject({ status: 'open', mode: 'ai' });
  });

  it('two people claiming at once: exactly one gets it (EC-G100)', async () => {
    const shop = await h.business('Claim Race');
    const a = await teammate(shop.tenantId, 'A');
    const b = await teammate(shop.tenantId, 'B');
    const { conversationId } = await handedOver(shop);
    const results = await Promise.allSettled([
      claimConversation(h.db, shop.tenantId, { conversationId, userId: a }),
      claimConversation(h.db, shop.tenantId, { conversationId, userId: b }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected');
    expect((refused as PromiseRejectedResult).reason).toBeInstanceOf(InboxError);
  });

  it('takes over a chat the AI is having; an assignee must be on the team; and hands it back', async () => {
    const shop = await h.business('Take Over');
    const ela = await teammate(shop.tenantId, 'Ela');
    const asha = await consented(shop);
    await shop.receive(textUpdate('Do you deliver to Pune?', asha));
    const [chat] = await shop.query((tx) =>
      tx.select({ id: schema.conversations.id }).from(schema.conversations),
    );
    // Replying to a chat the AI has takes it over (a "taken_over" handoff, claimed by her).
    await replyAsAgent(h.db, shop.tenantId, {
      conversationId: chat!.id,
      userId: ela,
      text: 'Hello from the team!',
    });
    expect(await conversationWork(h.db, shop.tenantId, chat!.id)).toMatchObject({
      mode: 'human',
      handoff: { reason: 'taken_over', claimedBy: { id: ela } },
    });
    // Someone from another account can't be given the chat.
    const stranger = (
      await h.db
        .insert(schema.authUsers)
        .values({ name: 'X', email: `${uuidv7()}@x.example` })
        .returning()
    )[0]!;
    await expect(
      assignConversation(h.db, shop.tenantId, {
        conversationId: chat!.id,
        assigneeUserId: stranger.id,
      }),
    ).rejects.toMatchObject({ code: 'not_a_member' });

    const asEla = { userId: ela, canAssign: false };
    await handBackToAi(h.db, shop.tenantId, chat!.id, asEla);
    const answered = await shop.receive(textUpdate('and to Delhi?', asha));
    expect(answered.ai).toEqual([expect.objectContaining({ status: 'replied' })]);
    await expect(handBackToAi(h.db, shop.tenantId, chat!.id, asEla)).rejects.toMatchObject({
      code: 'not_with_team',
    });
  });

  it('only the one who claimed a chat — or an owner or admin — hands it back or resolves it (T-103)', async () => {
    const shop = await h.business('Claimed Shop');
    const ela = await teammate(shop.tenantId, 'Ela');
    const ravi = await teammate(shop.tenantId, 'Ravi');
    const { conversationId } = await handedOver(shop);
    await claimConversation(h.db, shop.tenantId, { conversationId, userId: ela });

    const asRavi = { userId: ravi, canAssign: false };
    for (const end of [handBackToAi, resolveConversation]) {
      await expect(end(h.db, shop.tenantId, conversationId, asRavi)).rejects.toMatchObject({
        code: 'claimed_by_other',
        message: 'Ela is handling this chat.',
      });
    }
    expect(await conversationWork(h.db, shop.tenantId, conversationId)).toMatchObject({
      mode: 'human',
      handoff: { claimedBy: { id: ela }, endedAt: null },
    });
    // An owner or admin may step in.
    await resolveConversation(h.db, shop.tenantId, conversationId, {
      userId: ravi,
      canAssign: true,
    });
    expect(await conversationWork(h.db, shop.tenantId, conversationId)).toMatchObject({
      mode: 'ai',
      status: 'resolved',
    });
  });

  it("never sends the AI's reply once someone has taken the chat over (D-017)", async () => {
    const shop = await h.business('Race Shop');
    const ela = await teammate(shop.tenantId, 'Ela');
    const asha = await consented(shop);
    const waiting = await shop.receive(textUpdate('Do you deliver to Pune?', asha), {
      deliver: false,
    });
    const aiReply = waiting.ai[0]!.sends[0]!;
    const before = sentTo(shop, asha).length;

    // Taking over cancels what the AI had queued.
    await replyAsAgent(h.db, shop.tenantId, {
      conversationId: waiting.aiTurns[0]!.conversationId,
      userId: ela,
      text: 'Ela here!',
    });
    expect(
      await sendOutboundMessage(
        { tenantId: shop.tenantId, messageId: aiReply, isLastAttempt: false },
        h.deps,
      ),
    ).toEqual({ status: 'skipped', reason: 'cancelled' });
    expect(sentTo(shop, asha)).toHaveLength(before);

    // A takeover between the send's checks and the send itself: the reply still stays.
    const bob = await consented(shop);
    const next = await shop.receive(textUpdate('Is it cotton?', bob), { deliver: false });
    const late = next.ai[0]!.sends[0]!;
    const takeOver = () =>
      shop.query((tx) =>
        tx
          .update(schema.conversations)
          .set({ mode: 'human' })
          .where(eq(schema.conversations.id, next.aiTurns[0]!.conversationId)),
      );
    const outcome = await sendOutboundMessage(
      { tenantId: shop.tenantId, messageId: late, isLastAttempt: false },
      {
        ...h.deps,
        pacer: {
          acquire: async () => (await takeOver(), 0),
          pauseChannel: () => Promise.resolve(),
        },
      },
    );
    expect(outcome).toEqual({ status: 'cancelled', reason: 'human_took_over' });
    expect(sentTo(shop, bob).some((m) => m.text.includes('(mock AI)'))).toBe(false);
  });

  it('sends a failed reply again, and only a failed one', async () => {
    const shop = await h.business('Retry Shop');
    const ela = await teammate(shop.tenantId, 'Ela');
    const { person, conversationId } = await handedOver(shop);
    const messageId = await replyAsAgent(h.db, shop.tenantId, {
      conversationId,
      userId: ela,
      text: 'Second try',
    });
    await expect(retryFailedMessage(h.db, shop.tenantId, messageId)).rejects.toMatchObject({
      code: 'not_failed',
    });
    await shop.query((tx) =>
      tx
        .update(schema.messages)
        .set({ status: 'failed', errorCode: 'network', attempts: 8 })
        .where(eq(schema.messages.id, messageId)),
    );
    await retryFailedMessage(h.db, shop.tenantId, messageId);
    await sendOutboundMessage({ tenantId: shop.tenantId, messageId, isLastAttempt: false }, h.deps);
    expect(sentTo(shop, person).at(-1)?.text).toBe('Second try');
  });
});

describe('who may be written to (replyRule)', () => {
  const now = new Date('2026-11-25T12:00:00Z');
  const base = {
    channelType: 'telegram',
    channelStatus: 'active',
    blockedAt: null,
    lastInboundAt: now,
    now,
  };

  it('anyone who wrote, on Telegram and the web', () => {
    expect(replyRule(base)).toEqual({ allowed: true });
    expect(replyRule({ ...base, channelType: 'web' })).toEqual({ allowed: true });
  });

  it('not someone who blocked the bot, nor on a switched-off channel (EC-G101)', () => {
    expect(replyRule({ ...base, blockedAt: now })).toMatchObject({
      allowed: false,
      code: 'blocked',
    });
    expect(replyRule({ ...base, channelStatus: 'paused' })).toMatchObject({
      allowed: false,
      code: 'channel_off',
    });
  });

  it('on WhatsApp, only within 24 hours of their last message (EC-G102)', () => {
    const whatsapp = { ...base, channelType: 'whatsapp' };
    expect(
      replyRule({
        ...whatsapp,
        lastInboundAt: new Date(now.getTime() - WHATSAPP_WINDOW_MS + 60_000),
      }),
    ).toEqual({ allowed: true });
    expect(
      replyRule({
        ...whatsapp,
        lastInboundAt: new Date(now.getTime() - WHATSAPP_WINDOW_MS - 60_000),
      }),
    ).toMatchObject({ allowed: false, code: 'window_closed' });
  });
});
