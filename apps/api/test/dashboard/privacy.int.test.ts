/**
 * The dashboard's privacy routes: each bot's public notice, exporting one person's data, and
 * deleting it on their behalf (SECURITY.md §7.3, EC-J09, EC-J14).
 */
import { schema, withTenant } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

let h: DashboardHarness;
let tenantId: string;
let owner: TestMember;

beforeAll(async () => {
  h = await startDashboard();
  tenantId = await h.newAccount('Notice Shop');
  owner = await h.member(tenantId, 'owner');
});
afterAll(() => h.close());

async function personWithChat(botId: string) {
  return withTenant(h.db, tenantId, async (tx) => {
    const [channel] = await tx
      .insert(schema.channels)
      .values({ tenantId, botId, type: 'telegram', displayName: '@x_bot', status: 'disconnected' })
      .returning();
    const [contact] = await tx
      .insert(schema.contacts)
      .values({ tenantId, channelId: channel!.id, externalId: '123456', displayName: 'Ira' })
      .returning();
    const [conversation] = await tx
      .insert(schema.conversations)
      .values({
        tenantId,
        channelId: channel!.id,
        botId,
        contactId: contact!.id,
        externalChatId: '1',
      })
      .returning();
    await tx.insert(schema.messages).values({
      tenantId,
      conversationId: conversation!.id,
      channelId: channel!.id,
      direction: 'inbound',
      author: 'customer',
      text: 'my order is late',
      status: 'received',
    });
    return contact!.id;
  });
}

describe('privacy notices (EC-J14)', () => {
  it('serves each bot’s facts to anyone, with no sign-in', async () => {
    const bot = (
      await owner.client.post<{ id: string; handle: string }>('/api/bots', {
        name: 'Notice Bot',
        template: 'support',
      })
    ).body;
    await owner.client.patch(`/api/bots/${bot.id}`, { fallbackContact: 'help@notice.example' });
    const page = await h.client().get(`/api/public/bots/${bot.handle}/privacy`);
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      bot: 'Notice Bot',
      business: 'Notice Shop',
      contact: 'help@notice.example',
      handoff: true,
      retentionMonths: 12,
    });
    expect((await h.client().get('/api/public/bots/no-such-handle/privacy')).status).toBe(404);
    expect((await h.client().get('/api/public/bots/..%2f..%2fetc/privacy')).status).toBe(404);
  });
});

describe('a person’s data', () => {
  it('exports it as a file, and records who did', async () => {
    const bot = (
      await owner.client.post<{ id: string }>('/api/bots', { name: 'B', template: 'qa' })
    ).body;
    const contactId = await personWithChat(bot.id);
    const res = await fetch(`${h.baseUrl}/api/contacts/${contactId}/export`, {
      headers: { cookie: owner.client.cookieHeader() },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="replyo-data-/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = (await res.json()) as { conversations: { messages: { text: string }[] }[] };
    expect(data.conversations[0]!.messages[0]!.text).toBe('my order is late');
    const audit = await owner.client.get<{ entries: { action: string }[] }>('/api/audit');
    expect(audit.body.entries.map((e) => e.action)).toContain('contact.exported');
  });

  it('deletes it on the person’s behalf: queued at once, and gone once the worker runs', async () => {
    const bot = (
      await owner.client.post<{ id: string }>('/api/bots', { name: 'C', template: 'qa' })
    ).body;
    const contactId = await personWithChat(bot.id);
    const reply = await owner.client.post<{ requestId: string }>(
      `/api/contacts/${contactId}/erase`,
    );
    expect(reply.status).toBe(202);
    const { createPrivacyQueue, privacyJobIds } = await import('@replyo/queue');
    const queue = createPrivacyQueue(h.redis, h.queues.prefix);
    const job = await queue.getJob(privacyJobIds.erase(reply.body.requestId));
    expect(job?.data).toEqual({ tenantId, requestId: reply.body.requestId });
    await queue.close();

    const { processErasure } = await import('@replyo/core');
    const done = await processErasure(h.db, { tenantId, requestId: reply.body.requestId });
    expect(done.status).toBe('done');
    const contacts = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)),
    );
    expect(contacts).toHaveLength(0);
    expect((await owner.client.post(`/api/contacts/${contactId}/erase`)).status).toBe(404);
  });

  it('is for owners and admins: agents can read chats but not export or delete', async () => {
    const agent = await h.member(tenantId, 'agent');
    const bot = (
      await owner.client.post<{ id: string }>('/api/bots', { name: 'D', template: 'qa' })
    ).body;
    const contactId = await personWithChat(bot.id);
    expect((await agent.client.get(`/api/contacts/${contactId}/export`)).status).toBe(403);
    expect((await agent.client.post(`/api/contacts/${contactId}/erase`)).status).toBe(403);
  });
});
