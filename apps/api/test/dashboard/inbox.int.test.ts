/**
 * The team inbox and the leads list through the dashboard's API (Phase 5's screens): who may do
 * what, the reply rules, and the leads CSV. The pipeline itself is tested in the core's
 * inbox.int.test.ts. Maps to EC-G102, T-86 and T-103.
 */
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeBotToken, newBotId } from '../../../../test/fake-telegram.js';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

let h: DashboardHarness;
let tenantId: string;
let owner: TestMember;
let agent: TestMember;
let botId: string;

beforeAll(async () => {
  h = await startDashboard();
  tenantId = await h.newAccount('Inbox Account');
  owner = await h.member(tenantId, 'owner');
  agent = await h.member(tenantId, 'agent', 'Ela Agent');
  botId = (
    await owner.client.post<{ id: string }>('/api/bots', { name: 'Care', template: 'support' })
  ).body.id;
});
afterAll(() => h.close());

/** A chat handed to the team, on a channel of the given type. */
async function handedOver(type: 'web' | 'whatsapp', lastInboundAt = new Date()) {
  return withTenant(h.db, tenantId, async (tx) => {
    const [channel] = await tx
      .insert(schema.channels)
      .values({
        tenantId,
        botId,
        type,
        displayName: type === 'web' ? 'Web chat' : '+91 98000 00000',
        connectedAt: new Date(),
      })
      .onConflictDoNothing()
      .returning();
    const channelId =
      channel?.id ??
      (
        await tx
          .select({ id: schema.channels.id })
          .from(schema.channels)
          .where(eq(schema.channels.type, type))
      )[0]!.id;
    const [contact] = await tx
      .insert(schema.contacts)
      .values({
        tenantId,
        channelId,
        externalId: `visitor:${Math.random().toString(36).slice(2)}${Date.now()}`,
        displayName: '=HYPERLINK("http://evil.example")',
      })
      .returning();
    const [conversation] = await tx
      .insert(schema.conversations)
      .values({
        tenantId,
        channelId,
        botId,
        contactId: contact!.id,
        externalChatId: contact!.externalId,
        mode: 'human',
        lastInboundAt,
        lastMessageAt: lastInboundAt,
      })
      .returning();
    await tx
      .insert(schema.handoffs)
      .values({ tenantId, botId, conversationId: conversation!.id, reason: 'asked' });
    return { conversationId: conversation!.id, contactId: contact!.id };
  });
}

describe('the inbox through the API', () => {
  it('agents claim and reply; only owners and admins give chats to someone', async () => {
    const { conversationId } = await handedOver('web');
    const waiting = await agent.client.get<{ items: { conversationId: string }[] }>(
      '/api/inbox?filter=waiting',
    );
    expect(waiting.body.items.map((i) => i.conversationId)).toContain(conversationId);

    expect(
      (
        await agent.client.post(`/api/conversations/${conversationId}/assign`, {
          userId: agent.userId,
        })
      ).status,
    ).toBe(403);
    expect((await agent.client.post(`/api/conversations/${conversationId}/claim`)).status).toBe(
      200,
    );
    const reply = await agent.client.post<{ messageId: string }>(
      `/api/conversations/${conversationId}/reply`,
      { text: 'Hello, Ela here.' },
    );
    expect(reply.status).toBe(201);
    const [message] = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, reply.body.messageId)),
    );
    expect(message).toMatchObject({
      author: 'agent',
      status: 'queued',
      payload: expect.objectContaining({
        agent: { id: agent.userId, name: 'Ela Agent' },
      }) as unknown,
    });
    // The owner can give it to someone else, even though it's claimed.
    expect(
      (
        await owner.client.post(`/api/conversations/${conversationId}/assign`, {
          userId: owner.userId,
        })
      ).status,
    ).toBe(200);
    const work = await owner.client.get<{ handoff: { claimedBy: { id: string } } }>(
      `/api/conversations/${conversationId}/work`,
    );
    expect(work.body.handoff.claimedBy.id).toBe(owner.userId);
    // The agent can't take it back by ending it (T-103); the one who has it can.
    expect((await agent.client.post(`/api/conversations/${conversationId}/resolve`)).status).toBe(
      409,
    );
    expect((await owner.client.post(`/api/conversations/${conversationId}/resolve`)).status).toBe(
      200,
    );
  });

  it('refuses a WhatsApp reply 24 hours after their last message, and says why (EC-G102)', async () => {
    const { conversationId } = await handedOver('whatsapp', new Date(Date.now() - 25 * 3_600_000));
    const work = await agent.client.get<{ reply: { allowed: boolean; code?: string } }>(
      `/api/conversations/${conversationId}/work`,
    );
    expect(work.body.reply).toMatchObject({ allowed: false, code: 'window_closed' });
    const reply = await agent.client.post<{ error: string }>(
      `/api/conversations/${conversationId}/reply`,
      { text: 'Hello?' },
    );
    expect(reply.status).toBe(409);
    expect(reply.body.error).toBe('window_closed');
  });

  it('shows the leads to owners, and exports them as a CSV that runs no formulas (T-86)', async () => {
    const { conversationId, contactId } = await handedOver('web');
    await withTenant(h.db, tenantId, async (tx) => {
      // A lead is saved only under the consent line the bot sent (D-087).
      const [consent] = await tx
        .select({ channelId: schema.conversations.channelId })
        .from(schema.conversations)
        .where(eq(schema.conversations.id, conversationId));
      const [line] = await tx
        .insert(schema.messages)
        .values({
          tenantId,
          conversationId,
          channelId: consent!.channelId,
          direction: 'outbound',
          author: 'ai',
          text: 'To follow up, may we keep your name and number?',
          status: 'sent',
        })
        .returning({ id: schema.messages.id });
      await tx.insert(schema.leads).values({
        tenantId,
        botId,
        conversationId,
        contactId,
        status: 'saved',
        name: '=cmd|calc',
        phoneE164: '+919800000101',
        interest: 'Bulk order',
        consentVersion: 1,
        consentMessageId: line!.id,
        consentedAt: new Date(),
      });
    });
    expect((await agent.client.get('/api/leads')).status).toBe(403);
    const list = await owner.client.get<{ leads: { name: string; botId: string }[] }>(
      `/api/leads?botId=${botId}`,
    );
    expect(list.body.leads).toEqual([expect.objectContaining({ name: '=cmd|calc', botId })]);
    // Not JSON: the test client keeps it as `raw`.
    const csv = await owner.client.get<{ raw: string }>('/api/leads/export');
    expect(csv.headers.get('content-type')).toMatch(/^text\/csv/);
    expect(csv.headers.get('content-disposition')).toMatch(/^attachment; filename="leads-/);
    expect(csv.body.raw).toContain(`"'=cmd|calc"`);
  });

  it("serves a customer's photo safely, to this account only (D-105, T-106)", async () => {
    const telegramBotId = newBotId();
    const connected = await owner.client.post<{ channelId?: string }>(
      `/api/bots/${botId}/channels/telegram`,
      { token: fakeBotToken(telegramBotId) },
    );
    expect(connected.status).toBe(201);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const { file_id } = h.telegram.fake.addFile(telegramBotId, jpeg, 'photo.jpg');
    const messageId = await withTenant(h.db, tenantId, async (tx) => {
      const [channel] = await tx
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.type, 'telegram'));
      const [contact] = await tx
        .insert(schema.contacts)
        .values({ tenantId, channelId: channel!.id, externalId: '555001' })
        .returning();
      const [conversation] = await tx
        .insert(schema.conversations)
        .values({
          tenantId,
          channelId: channel!.id,
          botId,
          contactId: contact!.id,
          externalChatId: '555001',
        })
        .returning();
      const [message] = await tx
        .insert(schema.messages)
        .values({
          tenantId,
          conversationId: conversation!.id,
          channelId: channel!.id,
          direction: 'inbound',
          author: 'customer',
          kind: 'image',
          payload: { media: { ref: file_id, mimeType: 'image/jpeg' } },
          status: 'received',
        })
        .returning({ id: schema.messages.id });
      return message!.id;
    });

    const photo = await fetch(`${h.baseUrl}/api/messages/${messageId}/media`, {
      headers: { cookie: agent.client.cookieHeader(), 'x-forwarded-for': '203.0.113.9' },
    });
    expect(photo.status).toBe(200);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(photo.headers.get('content-disposition')).toMatch(/^inline; filename="photo.jpg"/);
    expect(photo.headers.get('x-content-type-options')).toBe('nosniff');
    expect(photo.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    // Nothing keeps a copy, the browser included (T-108).
    expect(photo.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await photo.arrayBuffer()).equals(jpeg)).toBe(true);

    // Another account's owner can't reach it: the same 404 as no such message.
    const otherAccount = await h.newAccount('Someone Else');
    const stranger = await h.member(otherAccount, 'owner');
    expect((await stranger.client.get(`/api/messages/${messageId}/media`)).status).toBe(404);
  });
});
