/**
 * WhatsApp through the shared pipeline (Phase 1, milestone 3), against the fake Graph API:
 * connecting a number, the conversation rules, delivery receipts and the send rules.
 */
import { sha256 } from '@replyo/crypto';
import { MockLlmProvider } from '@replyo/llm';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newPhoneNumberId } from '../../../test/fake-telegram.js';
import {
  createHarness,
  schema,
  type Harness,
  type WhatsAppTestBusiness,
} from '../../../test/harness.js';
import { createTestTenant } from '../../../test/tenants.js';
import {
  connectWhatsAppNumber,
  RetryableSendError,
  runAiTurn,
  sendOutboundMessage,
  texts,
  type Pacer,
  type WhatsAppConnectError,
} from '../src/index.js';

let h: Harness;
let shop: WhatsAppTestBusiness;
let customerCounter = 919_800_000_000;
const newCustomer = () => String((customerCounter += 1));

beforeAll(async () => {
  h = await createHarness();
  shop = await h.whatsappBusiness('Chai Point');
});
afterAll(async () => {
  await h.close();
});

const sentTo = (business: WhatsAppTestBusiness, waId: string) =>
  business.sent().filter((m) => m.to === waId);

const messageRow = async (business: WhatsAppTestBusiness, id: string) =>
  (
    await business.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, id)),
    )
  )[0];

/** A delivery receipt, shaped like Meta's (ARCHITECTURE §2 Step 5). */
const receipt = (
  business: WhatsAppTestBusiness,
  wamid: string,
  status: string,
  extra: Record<string, unknown> = {},
) => ({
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
              phone_number_id: business.phoneNumberId,
            },
            statuses: [
              {
                id: wamid,
                status,
                timestamp: String(Math.floor(Date.now() / 1000)),
                recipient_id: '919800000001',
                ...extra,
              },
            ],
          },
        },
      ],
    },
  ],
});

/** Sends one AI-style reply to a fresh customer and returns its message ID and wamid. */
async function oneSentReply() {
  const waId = newCustomer();
  const result = await shop.receive({ from: waId, text: 'hello' });
  const replyId = result.ai[0]!.sends[0]!;
  const row = await messageRow(shop, replyId);
  return { waId, replyId, wamid: row!.providerMessageId! };
}

describe('connecting a WhatsApp number (D-029)', () => {
  it("checks the credentials with Meta, encrypts the secrets, and keeps only the verify token's hash", async () => {
    const [account] = await shop.query((tx) =>
      tx
        .select()
        .from(schema.whatsappAccounts)
        .where(eq(schema.whatsappAccounts.channelId, shop.channelId)),
    );
    expect(account?.tokenCiphertext).toBeInstanceOf(Buffer);
    expect(account?.appSecretCiphertext?.toString('utf8')).not.toContain(shop.appSecret);
    expect(account?.verifyTokenHash).toEqual(sha256(shop.verifyToken));
    expect(shop.webhookPath).toMatch(/^\/webhooks\/whatsapp\/t\/[A-Za-z0-9_-]{22,}$/);
    const [channel] = await shop.query((tx) =>
      tx.select().from(schema.channels).where(eq(schema.channels.id, shop.channelId)),
    );
    expect(channel).toMatchObject({ type: 'whatsapp', status: 'active' });
  });

  it('refuses a number another business already uses, and credentials Meta rejects', async () => {
    const connect = (tenantId: string, phoneNumberId: string) =>
      connectWhatsAppNumber({
        ...h.deps,
        graphBaseUrl: h.telegram.graphBaseUrl,
        apiVersion: 'v27.0',
        tenantId,
        botId: tenantId,
        phoneNumberId,
        wabaId: '812345678',
        accessToken: `fake-${'t'.repeat(30)}`,
        appSecret: 'a'.repeat(32),
      }).catch((err: unknown) => (err as WhatsAppConnectError).code);

    expect(await connect(await createTestTenant(h.db), shop.phoneNumberId)).toBe(
      'already_connected',
    );

    const rejected = newPhoneNumberId();
    h.telegram.whatsapp.injectFailure(rejected, {
      method: 'getPhoneNumber',
      httpStatus: 401,
      code: 190,
      message: 'Invalid OAuth access token',
    });
    expect(await connect(await createTestTenant(h.db), rejected)).toBe('invalid_credentials');
  });
});

describe('a WhatsApp conversation', () => {
  it('greets with a notice (no Agree button), answers with the AI, and records the verified phone', async () => {
    const waId = newCustomer();
    const result = await shop.receive({
      from: waId,
      name: 'Priya',
      text: 'do you deliver to Indiranagar?',
    });
    expect(result.ai[0]?.status).toBe('replied');

    const [notice, reply] = sentTo(shop, waId);
    // Each bot links to its own privacy page (EC-J14).
    const [bot] = await shop.query((tx) =>
      tx.select({ handle: schema.bots.handle }).from(schema.bots),
    );
    expect(notice?.text).toBe(
      `*Hi! I'm the assistant for Chai Point.*\n\nI use AI to answer your questions, and a person from Chai Point can take over at any time.\n\nThis chat is kept for up to 12 months to help you. Privacy notice: https://replyo.example/privacy/${bot!.handle}\n\nSend STOP at any time to turn off automated replies.`,
    );
    expect(notice?.params).not.toHaveProperty('interactive');
    expect(reply?.text).toContain('(mock AI)');

    const [contact] = await shop.query((tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.externalId, waId)),
    );
    expect(contact).toMatchObject({ phoneE164: `+${waId}`, displayName: 'Priya' });
    expect(contact?.phoneVerifiedAt).toBeInstanceOf(Date);

    await shop.receive({ from: waId, text: 'and Koramangala?' });
    expect(sentTo(shop, waId)).toHaveLength(3); // no second notice
  });

  it('STOP turns automated replies off, START turns them back on (D-016)', async () => {
    const waId = newCustomer();
    await shop.receive({ from: waId, text: 'hi' });
    await shop.receive({ from: waId, text: 'STOP' });
    expect(sentTo(shop, waId).at(-1)?.text).toBe(
      "You won't get automated replies from Chai Point any more. Send START to turn them back on.",
    );
    const silent = sentTo(shop, waId).length;
    await shop.receive({ from: waId, text: 'hello?' });
    expect(sentTo(shop, waId)).toHaveLength(silent);

    await shop.receive({ from: waId, text: 'START' });
    expect(sentTo(shop, waId).at(-1)?.text).toBe(texts.welcomeBack('en', 'Chai Point'));
    await shop.receive({ from: waId, text: 'menu please' });
    expect(sentTo(shop, waId).at(-1)?.text).toContain('(mock AI)');
  });

  it('asks for text when it gets a voice note (D-028)', async () => {
    const waId = newCustomer();
    await shop.receive({ from: waId, text: 'hi' });
    const before = h.llm.requests.length;
    await shop.receive({ from: waId, type: 'audio', voice: true });
    expect(sentTo(shop, waId).at(-1)?.text).toBe(texts.mediaFallback('en', 'Chai Point'));
    expect(h.llm.requests).toHaveLength(before);
  });

  it("ignores items for another number in the same payload — one app can't write into another's chats", async () => {
    const waId = newCustomer();
    const { payload } = await h.telegram.whatsapp.injectInbound(newPhoneNumberId(), {
      from: waId,
      text: 'hi',
    });
    const result = await shop.receivePayload(payload);
    expect(result).toMatchObject({ status: 'ignored', sends: [], aiTurns: [] });
  });
});

describe('delivery receipts (ARCHITECTURE §5)', () => {
  it('move a message forward only: a late "delivered" never undoes "read"', async () => {
    const { replyId, wamid } = await oneSentReply();
    expect((await messageRow(shop, replyId))?.status).toBe('sent');
    await shop.receivePayload(receipt(shop, wamid, 'read'));
    await shop.receivePayload(
      receipt(shop, wamid, 'delivered', {
        pricing: {
          billable: true,
          pricing_model: 'PMP',
          category: 'service',
          type: 'free_customer_service',
        },
      }),
    );
    const row = await messageRow(shop, replyId);
    expect(row?.status).toBe('read');
    expect(row?.payload).toMatchObject({ pricing: { category: 'service' } }); // cost data kept (D-021)
  });

  it('name the reason when Meta reports a failure later, and pause the number for account problems', async () => {
    const window = await oneSentReply();
    await shop.receivePayload(
      receipt(shop, window.wamid, 'failed', {
        errors: [{ code: 131047, title: 'Re-engagement message' }],
      }),
    );
    expect(await messageRow(shop, window.replyId)).toMatchObject({
      status: 'failed',
      errorCode: 'window_closed',
    });

    const other = await h.whatsappBusiness('Unpaid Shop');
    const waId = newCustomer();
    const result = await other.receive({ from: waId, text: 'hi' });
    const row = await messageRow(other, result.ai[0]!.sends[0]!);
    await other.receivePayload(
      receipt(other, row!.providerMessageId!, 'failed', {
        errors: [{ code: 131042, title: 'Payment issue' }],
      }),
    );
    const [channel] = await other.query((tx) =>
      tx.select().from(schema.channels).where(eq(schema.channels.id, other.channelId)),
    );
    expect(channel?.status).toBe('paused');
  });
});

describe('sending on WhatsApp (§4.4, §4.5)', () => {
  const pacer = () => {
    const pauseChannel = vi.fn(() => Promise.resolve());
    const value: Pacer = { acquire: vi.fn(() => Promise.resolve(0)), pauseChannel };
    return { value, pauseChannel };
  };

  async function queuedReply() {
    const waId = newCustomer();
    const result = await shop.receive({ from: waId, text: 'hi' }, { deliver: false });
    return { waId, messageId: result.ai[0]!.sends[0]! };
  }

  it("keeps what the AI wrote: a code in angle brackets isn't markup (<WELCOME10>)", async () => {
    const waId = newCustomer();
    const waiting = await shop.receive({ from: waId, text: 'any discount?' }, { ai: false });
    const llm = new MockLlmProvider({
      respond: () => ({ reply: 'Use <WELCOME10> & save', no_reply: false, needs_human: false }),
    });
    const result = await runAiTurn(
      { tenantId: shop.tenantId, ...waiting.aiTurns[0]! },
      { ...h.deps, llm },
      { leaseOwner: `test-${waiting.aiTurns[0]!.messageId}`, isLastAttempt: true },
    );
    await sendOutboundMessage(
      { tenantId: shop.tenantId, messageId: result.sends[0]!, isLastAttempt: false },
      h.deps,
    );
    expect(sentTo(shop, waId).at(-1)?.text).toBe('Use <WELCOME10> & save');
  });

  it('fails a reply with nothing left to send, rather than calling it sent', async () => {
    const { waId, messageId } = await queuedReply();
    const before = sentTo(shop, waId).length;
    await shop.query((tx) =>
      tx.update(schema.messages).set({ text: '  ' }).where(eq(schema.messages.id, messageId)),
    );
    const outcome = await sendOutboundMessage(
      { tenantId: shop.tenantId, messageId, isLastAttempt: false },
      h.deps,
    );
    expect(outcome).toEqual({ status: 'failed', reason: 'empty_message' });
    expect(await messageRow(shop, messageId)).toMatchObject({
      status: 'failed',
      errorCode: 'empty_message',
    });
    expect(sentTo(shop, waId)).toHaveLength(before);
  });

  it('cancels a reply once the 24-hour window has closed', async () => {
    const { messageId } = await queuedReply();
    await shop.query(async (tx) => {
      const row = (
        await tx.select().from(schema.messages).where(eq(schema.messages.id, messageId))
      )[0]!;
      await tx
        .update(schema.conversations)
        .set({ lastInboundAt: new Date(Date.now() - 25 * 3_600_000) })
        .where(eq(schema.conversations.id, row.conversationId));
    });
    const outcome = await sendOutboundMessage(
      { tenantId: shop.tenantId, messageId, isLastAttempt: false },
      h.deps,
    );
    expect(outcome).toEqual({ status: 'cancelled', reason: 'window_closed' });
  });

  it("waits out one customer's rate limit (131056) without pausing the whole number", async () => {
    const { messageId } = await queuedReply();
    h.telegram.whatsapp.injectFailure(shop.phoneNumberId, {
      method: 'sendMessage',
      httpStatus: 400,
      code: 131056,
      message: 'Pair rate limit hit',
    });
    const { value, pauseChannel } = pacer();
    const error = await sendOutboundMessage(
      { tenantId: shop.tenantId, messageId, isLastAttempt: false },
      { ...h.deps, pacer: value },
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RetryableSendError);
    expect(pauseChannel).not.toHaveBeenCalled();
    expect((await messageRow(shop, messageId))?.status).toBe('queued');
  });

  it('pauses the whole number for its throughput limit (130429)', async () => {
    const { messageId } = await queuedReply();
    h.telegram.whatsapp.injectFailure(shop.phoneNumberId, {
      method: 'sendMessage',
      httpStatus: 400,
      code: 130429,
      message: 'Rate limit hit',
    });
    const { value, pauseChannel } = pacer();
    await sendOutboundMessage(
      { tenantId: shop.tenantId, messageId, isLastAttempt: false },
      { ...h.deps, pacer: value },
    ).catch(() => undefined);
    expect(pauseChannel).toHaveBeenCalledWith(
      { tenantId: shop.tenantId, channelId: shop.channelId },
      5_000,
    );
  });

  it('pauses the number when Meta rejects the token (190), keeping the message as failed', async () => {
    const other = await h.whatsappBusiness('Expired Token Shop');
    const waId = newCustomer();
    const result = await other.receive({ from: waId, text: 'hi' }, { deliver: false });
    const messageId = result.ai[0]!.sends[0]!;
    h.telegram.whatsapp.injectFailure(other.phoneNumberId, {
      method: 'sendMessage',
      httpStatus: 401,
      code: 190,
      message: 'Error validating access token',
    });
    const outcome = await sendOutboundMessage(
      { tenantId: other.tenantId, messageId, isLastAttempt: false },
      h.deps,
    );
    expect(outcome).toEqual({ status: 'failed', reason: 'channel_paused' });
    const [channel] = await other.query((tx) =>
      tx.select().from(schema.channels).where(eq(schema.channels.id, other.channelId)),
    );
    expect(channel?.status).toBe('paused');
  });
});
