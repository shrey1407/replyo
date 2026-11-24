/**
 * The send step under failure (ARCHITECTURE §4.4–4.6): retry or give up, flood control,
 * the HTML fallback, revoked tokens, and at-least-once after a crash (D-006).
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  queueReply,
  RetryableSendError,
  sendOutboundMessage,
  SendPacedError,
  type Pacer,
} from '../src/index.js';
import { withTenant } from '@replyo/db';

let h: Harness;
let shop: TestBusiness;
let personCounter = 800_000_000;

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Send Test Shop');
});
afterAll(() => h.close());

/** A consented customer, and a fresh queued reply to them (not yet sent). */
async function queuedReply(text = 'Your order shipped.') {
  const person = { userId: (personCounter += 1) };
  await shop.receive(textUpdate('/start', person));
  const notice = shop.sent().findLast((s) => String(s.params.chat_id) === String(person.userId));
  await shop.receive(buttonTap(buttonsOf(notice)[0]!, person));
  const [conversation] = await shop.query((tx) =>
    tx
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId))
      .where(eq(schema.contacts.externalId, String(person.userId))),
  );
  const messageId = await withTenant(h.db, shop.tenantId, (tx) =>
    queueReply(tx, {
      tenantId: shop.tenantId,
      conversationId: conversation!.id,
      channelId: shop.channelId,
      text,
      purpose: 'conversation',
    }),
  );
  return { person, messageId };
}

const send = (messageId: string, options: { isLastAttempt?: boolean; pacer?: Pacer } = {}) =>
  sendOutboundMessage(
    { tenantId: shop.tenantId, messageId, isLastAttempt: options.isLastAttempt ?? false },
    { ...h.deps, pacer: options.pacer },
  );

const messageRow = async (messageId: string) =>
  (
    await shop.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, messageId)),
    )
  )[0]!;

const fail = (errorCode: number, description: string, retryAfter?: number) =>
  h.telegram.fake.injectFailure(shop.botId, {
    method: 'sendMessage',
    errorCode,
    description,
    retryAfter,
  });

describe('sendOutboundMessage', () => {
  it('sends and records the provider message ID', async () => {
    const { person, messageId } = await queuedReply();
    await expect(send(messageId)).resolves.toEqual({ status: 'sent' });
    const row = await messageRow(messageId);
    expect(row.status).toBe('sent');
    expect(row.providerMessageId).toMatch(new RegExp(`^${person.userId}:\\d+$`));
  });

  it("obeys flood control: retries after Telegram's retry_after and pauses the whole bot (EC-N29)", async () => {
    const { messageId } = await queuedReply();
    const pauseChannel = vi.fn(() => Promise.resolve());
    const pacer: Pacer = { acquire: vi.fn(() => Promise.resolve(0)), pauseChannel };
    fail(429, 'Too Many Requests: retry after 3', 3);

    const error = await send(messageId, { pacer }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryableSendError);
    expect(error).toMatchObject({ retryAfterMs: 3_000 });
    expect(pauseChannel).toHaveBeenCalledWith(
      { tenantId: shop.tenantId, channelId: shop.channelId },
      3_000,
    );
    expect((await messageRow(messageId)).status).toBe('queued');

    await expect(send(messageId, { pacer })).resolves.toEqual({ status: 'sent' });
  });

  it('retries server errors, and fails visibly once retries run out', async () => {
    const { messageId } = await queuedReply();
    fail(502, 'Bad Gateway');
    await expect(send(messageId)).rejects.toBeInstanceOf(RetryableSendError);
    fail(502, 'Bad Gateway');
    await expect(send(messageId, { isLastAttempt: true })).resolves.toEqual({
      status: 'failed',
      reason: 'retries_exhausted',
    });
  });

  it('gives up on a customer who blocked the bot, and remembers it', async () => {
    const { person, messageId } = await queuedReply();
    fail(403, 'Forbidden: bot was blocked by the user');
    await expect(send(messageId)).resolves.toEqual({ status: 'failed', reason: 'blocked' });
    const [contact] = await shop.query((tx) =>
      tx
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.externalId, String(person.userId))),
    );
    expect(contact?.blockedAt).toBeInstanceOf(Date);
  });

  it('resends as plain text when Telegram rejects our HTML (EC-N28)', async () => {
    const { messageId } = await queuedReply('<b>Shipped</b> today');
    fail(400, "Bad Request: can't parse entities: Unsupported start tag");
    await expect(send(messageId)).resolves.toEqual({ status: 'sent' });
    const last = shop.sent().at(-1)!;
    expect(last.text).toBe('Shipped today');
    expect(last.params.parse_mode).toBeUndefined();
  });

  it('pauses the bot when Telegram rejects its token (EC-N30)', async () => {
    const shop2 = await h.business('Revoked Token Shop');
    const original = shop;
    shop = shop2;
    try {
      const { messageId } = await queuedReply();
      fail(401, 'Unauthorized');
      await expect(send(messageId)).resolves.toEqual({
        status: 'failed',
        reason: 'channel_paused',
      });
      const [channel] = await shop.query((tx) => tx.select().from(schema.channels));
      expect(channel?.status).toBe('paused');
    } finally {
      shop = original;
    }
  });

  it('waits for the pacer without sending (the job is delayed, not failed)', async () => {
    const { messageId } = await queuedReply();
    const pacer: Pacer = {
      acquire: () => Promise.resolve(700),
      pauseChannel: () => Promise.resolve(),
    };
    const before = shop.sent().length;
    const error = await send(messageId, { pacer }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SendPacedError);
    expect(error).toMatchObject({ waitMs: 700 });
    expect(shop.sent().length).toBe(before);
    expect((await messageRow(messageId)).status).toBe('queued');
  });

  it("re-sends a message a crashed worker left 'sending': at-least-once, never lost (D-006)", async () => {
    const { messageId } = await queuedReply();
    await shop.query((tx) =>
      tx
        .update(schema.messages)
        .set({ status: 'sending' })
        .where(eq(schema.messages.id, messageId)),
    );
    await expect(send(messageId)).resolves.toEqual({ status: 'sent' });
    await expect(send(messageId)).resolves.toEqual({ status: 'skipped', reason: 'sent' });
  });

  it('never sends automated messages to a customer who opted out, but still confirms the opt-out', async () => {
    const { person, messageId } = await queuedReply();
    await shop.receive(textUpdate('/stop', person)); // confirmation is a compliance message
    expect(shop.sent().at(-1)?.text).toContain('any more');
    await expect(send(messageId)).resolves.toEqual({ status: 'cancelled', reason: 'opted_out' });
  });
});
