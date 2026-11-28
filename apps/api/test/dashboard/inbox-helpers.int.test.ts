/**
 * The inbox's saved replies and AI drafts through the dashboard's API: who may do what (agents
 * use saved replies but can't write them), what is checked, the live hint to other tabs, the
 * per-person limit on drafts, and a reply that started as a draft. The core's
 * inbox-helpers.int.test.ts covers the pipeline itself.
 */
import { randomUUID } from 'node:crypto';
import { schema, withTenant } from '@replyo/db';
import { MockLlmProvider } from '@replyo/llm';
import { eq } from 'drizzle-orm';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, startDashboard, type DashboardHarness, type TestMember } from './harness.js';

interface SavedReplyBody {
  id: string;
  shortcut: string;
  body: string;
  updatedBy: { id: string; name: string } | null;
}
interface DraftBody {
  id: string;
  text: string;
  sources: { title: string }[];
  notSure: boolean;
}

const llm = new MockLlmProvider();
let h: DashboardHarness;
let tenantId: string;
let owner: TestMember;
let admin: TestMember;
let agent: TestMember;
let botId: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  h = await startDashboard({ llm });
  tenantId = await h.newAccount('Helpers Account');
  owner = await h.member(tenantId, 'owner');
  admin = await h.member(tenantId, 'admin');
  agent = await h.member(tenantId, 'agent', 'Ela Agent');
  botId = (
    await owner.client.post<{ id: string }>('/api/bots', { name: 'Care', template: 'support' })
  ).body.id;
});
afterAll(async () => {
  for (const socket of sockets) socket.disconnect();
  await h.close();
});

/** A web chat handed to the team, with the customer's question waiting for an answer. */
async function handedOver(question: string) {
  return withTenant(h.db, tenantId, async (tx) => {
    const [channel] = await tx
      .insert(schema.channels)
      .values({ tenantId, botId, type: 'web', displayName: 'Web chat', connectedAt: new Date() })
      .onConflictDoNothing()
      .returning();
    const channelId =
      channel?.id ??
      (
        await tx
          .select({ id: schema.channels.id })
          .from(schema.channels)
          .where(eq(schema.channels.botId, botId))
      )[0]!.id;
    const externalId = `visitor:${randomUUID()}`;
    const [contact] = await tx
      .insert(schema.contacts)
      .values({ tenantId, channelId, externalId, displayName: 'Meera' })
      .returning();
    const [conversation] = await tx
      .insert(schema.conversations)
      .values({
        tenantId,
        channelId,
        botId,
        contactId: contact!.id,
        externalChatId: externalId,
        mode: 'human',
        lastInboundAt: new Date(),
        lastMessageAt: new Date(),
      })
      .returning();
    await tx
      .insert(schema.handoffs)
      .values({ tenantId, botId, conversationId: conversation!.id, reason: 'asked' });
    await tx.insert(schema.messages).values({
      tenantId,
      conversationId: conversation!.id,
      channelId,
      direction: 'inbound',
      author: 'customer',
      text: question,
      status: 'received',
    });
    return conversation!.id;
  });
}

const setBudget = (microUsd: number) =>
  withTenant(h.db, tenantId, (tx) =>
    tx.update(schema.bots).set({ dailyBudgetMicroUsd: microUsd }).where(eq(schema.bots.id, botId)),
  );

describe('saved replies through the API', () => {
  it('everyone who works the inbox uses them; only owners and admins write them', async () => {
    const refund = await owner.client.post<SavedReplyBody>('/api/saved-replies', {
      shortcut: '/Refund',
      body: 'Refunds take 5 to 7 days.',
    });
    expect(refund.status).toBe(201);
    expect(refund.body).toMatchObject({
      shortcut: 'refund',
      updatedBy: { id: owner.userId, name: 'owner person' },
    });
    const hours = await admin.client.post<SavedReplyBody>('/api/saved-replies', {
      shortcut: 'hours',
      body: 'We are open 10 to 7.',
    });
    expect(hours.status).toBe(201);

    const listed = await agent.client.get<{
      savedReplies: SavedReplyBody[];
      limits: { bodyMax: number };
    }>('/api/saved-replies');
    expect(listed.status).toBe(200);
    expect(listed.body.savedReplies.map((r) => r.shortcut)).toEqual(['hours', 'refund']);
    expect(listed.body.limits.bodyMax).toBe(2_000);

    // An agent puts them in the reply box, but can't write them.
    const path = `/api/saved-replies/${refund.body.id}`;
    expect(
      (await agent.client.post('/api/saved-replies', { shortcut: 'x', body: 'x' })).status,
    ).toBe(403);
    expect((await agent.client.patch(path, { body: 'Mine now' })).status).toBe(403);
    expect((await agent.client.delete(path)).status).toBe(403);

    const changed = await admin.client.patch<SavedReplyBody>(path, {
      body: 'Refunds take a week.',
    });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      body: 'Refunds take a week.',
      updatedBy: { id: admin.userId, name: 'admin person' },
    });
    expect((await owner.client.delete(`/api/saved-replies/${hours.body.id}`)).status).toBe(200);
    expect((await owner.client.delete(`/api/saved-replies/${hours.body.id}`)).status).toBe(404);

    const audit = await owner.client.get<{
      entries: { action: string; details: Record<string, unknown> }[];
    }>('/api/audit');
    expect(
      audit.body.entries.filter((e) => e.action.startsWith('saved_reply.')).map((e) => e.action),
    ).toEqual([
      'saved_reply.deleted',
      'saved_reply.updated',
      'saved_reply.created',
      'saved_reply.created',
    ]);
  });

  it('checks what is sent, and refuses a shortcut that is already used', async () => {
    for (const body of [
      { shortcut: 'two words', body: 'x' },
      { shortcut: 'ok' },
      { shortcut: 'ok', body: '   ' },
      { shortcut: 'ok', body: 'x'.repeat(2_001) },
      { shortcut: 'ok', body: 'x', tenantId: randomUUID() },
    ]) {
      const reply = await owner.client.post('/api/saved-replies', body);
      expect(reply.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(reply.body.error).toBe('invalid_input');
    }
    const first = await owner.client.post<SavedReplyBody>('/api/saved-replies', {
      shortcut: 'thanks',
      body: 'Thank you for your patience!',
    });
    const twice = await owner.client.post('/api/saved-replies', {
      shortcut: 'Thanks',
      body: 'Again',
    });
    expect(twice.status).toBe(409);
    expect(twice.body).toMatchObject({ error: 'shortcut_taken' });
    expect((await owner.client.patch(`/api/saved-replies/${first.body.id}`, {})).status).toBe(400);
    expect(
      (await owner.client.patch(`/api/saved-replies/${randomUUID()}`, { body: 'x' })).status,
    ).toBe(404);
    expect((await owner.client.patch('/api/saved-replies/not-an-id', { body: 'x' })).status).toBe(
      404,
    );
  });

  it("tells the account's other open tabs, with the reply's ID only", async () => {
    const socket = connect(h.baseUrl, {
      path: '/socket.io',
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { origin: ORIGIN, cookie: agent.client.cookieHeader() },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    const heard = new Promise<Record<string, string>>((resolve) =>
      socket.once('saved-reply.updated', resolve),
    );
    const created = await owner.client.post<SavedReplyBody>('/api/saved-replies', {
      shortcut: 'live-one',
      body: 'Something only the team should read in the API',
    });
    const hint = await heard;
    expect(hint).toMatchObject({ savedReplyId: created.body.id });
    expect(JSON.stringify(hint)).not.toContain('only the team');
  });
});

describe('AI drafts through the API', () => {
  it('drafts a reply for the chat; the reply sent from it keeps how much was changed', async () => {
    const conversationId = await handedOver('Do you deliver on Sundays?');
    const asked = llm.requests.length;
    const draft = await agent.client.post<DraftBody>(
      `/api/conversations/${conversationId}/ai-draft`,
    );
    expect(draft.status).toBe(200);
    expect(draft.body.text).toContain('Do you deliver on Sundays?');
    expect(draft.body.text).not.toMatch(/&quot;|<[a-z]/);
    expect(draft.body).toMatchObject({ sources: [], notSure: false });
    // No tools reach the AI from the inbox.
    expect(llm.requests.slice(asked).every((r) => r.tools === undefined)).toBe(true);

    // The draft rides along only as its ID and the text it was, both checked.
    const path = `/api/conversations/${conversationId}/reply`;
    for (const aiDraft of [
      { id: 'not-an-id', text: draft.body.text },
      { id: draft.body.id, text: '' },
      { id: draft.body.id, text: draft.body.text, extra: true },
    ]) {
      expect((await agent.client.post(path, { text: 'Hello', aiDraft })).status).toBe(400);
    }
    const text = 'Yes, we deliver on Sundays too, before 2 pm.';
    const sent = await agent.client.post<{ messageId: string }>(path, {
      text,
      aiDraft: { id: draft.body.id, text: draft.body.text },
    });
    expect(sent.status).toBe(201);
    const [message] = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, sent.body.messageId)),
    );
    const kept = message!.payload.ai_draft as { id: string; changed: number };
    expect(kept.id).toBe(draft.body.id);
    expect(kept.changed).toBeGreaterThan(0);
    expect(kept.changed).toBeLessThanOrEqual(1);
    expect(JSON.stringify(message!.payload)).not.toContain('mock AI');

    const insights = await owner.client.get<{ aiDrafts: { sent: number; changedAverage: number } }>(
      '/api/insights?days=7',
    );
    expect(insights.body.aiDrafts).toEqual({ sent: 1, changedAverage: kept.changed });
  });

  it("says so when the bot's budget is used up, or the AI is down", async () => {
    const conversationId = await handedOver('Is the jacket waterproof?');
    const path = `/api/conversations/${conversationId}/ai-draft`;
    await setBudget(0);
    try {
      const over = await agent.client.post(path);
      expect(over.status).toBe(409);
      expect(over.body).toMatchObject({ error: 'over_budget' });
      expect(String(over.body.message)).toMatch(/budget/);
    } finally {
      await setBudget(2_000_000);
    }
    llm.failNext('server', 3);
    const down = await agent.client.post(path);
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ error: 'ai_unavailable' });
    // Another account's chat is nothing at all.
    const stranger = await h.member(await h.newAccount('Elsewhere'), 'owner');
    expect((await stranger.client.post(path)).status).toBe(404);
  });

  it('gives each person a few drafts a minute', async () => {
    const busy = await h.member(await h.newAccount('Busy Drafts'), 'agent');
    // The limit counts before anything is looked up, so made-up chats count too.
    for (let i = 0; i < 30; i += 1) {
      expect((await busy.client.post(`/api/conversations/${randomUUID()}/ai-draft`)).status).toBe(
        404,
      );
    }
    const limited = await busy.client.post(`/api/conversations/${randomUUID()}/ai-draft`);
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('rate_limited');
    // Someone else on the team still can.
    expect((await agent.client.post(`/api/conversations/${randomUUID()}/ai-draft`)).status).toBe(
      404,
    );
  });
});
