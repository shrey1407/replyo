/**
 * The builder's API: bots, content, the gap list, conversations, costs, and connecting
 * Telegram and WhatsApp. Maps to EC-Q05, EC-Q06, EC-G07, T-08, T-26 and T-44.
 */
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { schema, withTenant } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeBotToken, newBotId, newPhoneNumberId } from '../../../../test/fake-telegram.js';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

let h: DashboardHarness;
let tenantId: string;
let owner: TestMember;
let admin: TestMember;

interface BotReply {
  id: string;
  name: string;
  handle: string;
  template: string;
  status: string;
  appearance: Record<string, unknown>;
  privacyUrl: string;
}

beforeAll(async () => {
  h = await startDashboard();
  tenantId = await h.newAccount('Builder Shop');
  // More bots than any sold plan has room for: on Replyo's own demo plan.
  await h.comp(tenantId);
  owner = await h.member(tenantId, 'owner');
  admin = await h.member(tenantId, 'admin');
});
afterAll(() => h.close());

const newBot = async (template = 'qa', name = 'Helper') =>
  (await owner.client.post<BotReply>('/api/bots', { name, template })).body;

describe('bots', () => {
  it('creates a bot from a type, as a draft with that type’s skills', async () => {
    const reply = await owner.client.post<BotReply & { skills: object; grounded: boolean }>(
      '/api/bots',
      { name: 'Care Desk', template: 'support' },
    );
    expect(reply.status).toBe(201);
    expect(reply.body).toMatchObject({
      name: 'Care Desk',
      template: 'support',
      status: 'draft',
      grounded: true,
      skills: { handoff: true, tickets: true, orders: true },
    });
    expect(reply.body.privacyUrl).toBe(`http://localhost:3200/privacy/${reply.body.handle}`);
    const list = await owner.client.get<{ bots: { id: string; sources: object }[] }>('/api/bots');
    expect(list.body.bots.find((b) => b.id === reply.body.id)?.sources).toEqual({
      total: 0,
      ready: 0,
      failed: 0,
      reading: 0,
    });
  });

  it('keeps a handle once links have gone out, and changes nothing when a change is refused', async () => {
    const bot = await newBot();
    const renamed = await owner.client.patch<BotReply>(`/api/bots/${bot.id}`, {
      handle: `fresh-${h.unique()}`,
    });
    expect(renamed.status).toBe(200);
    // A refused change writes nothing, not even the looks that came with it.
    const taken = await owner.client.patch(`/api/bots/${bot.id}`, {
      handle: renamed.body.handle === bot.handle ? 'x' : (await newBot()).handle,
      appearance: { accentColor: '#123456' },
    });
    expect(taken.body.error).toBe('handle_taken');
    const after = await owner.client.get<BotReply>(`/api/bots/${bot.id}`);
    expect(after.body.appearance.accentColor).toBeUndefined();
    // Connected to Telegram: its privacy link is out there, so the handle stays.
    await owner.client.post(`/api/bots/${bot.id}/channels/telegram`, {
      token: fakeBotToken(newBotId()),
    });
    const locked = await owner.client.patch(`/api/bots/${bot.id}`, {
      handle: `later-${h.unique()}`,
    });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toBe('handle_locked');
  });

  it('lets a draft its team has only tested change its handle, and fixes it once live (D-119)', async () => {
    const bot = await newBot('qa', 'Ecommerce site bot');
    // The test chat on the Publish tab: the team's own, so nobody else has the link yet.
    expect((await owner.client.post(`/api/bots/${bot.id}/test-chat`, {})).status).toBe(201);
    const read = await owner.client.get<BotReply & { handleLocked: boolean }>(
      `/api/bots/${bot.id}`,
    );
    expect(read.body.handleLocked).toBe(false);
    const renamed = await owner.client.patch<BotReply & { handleLocked: boolean }>(
      `/api/bots/${bot.id}`,
      { name: 'Amazon Bot', handle: `amazon-${h.unique()}` },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ name: 'Amazon Bot', handleLocked: false });
    // Live: its link and QR code work now, so people may have them.
    const live = await owner.client.patch<{ handleLocked: boolean }>(`/api/bots/${bot.id}`, {
      status: 'live',
    });
    expect(live.body.handleLocked).toBe(true);
    const moved = await owner.client.patch(`/api/bots/${bot.id}`, {
      name: 'Amazon Help',
      handle: `later-${h.unique()}`,
    });
    expect(moved.status).toBe(409);
    expect(moved.body.error).toBe('handle_locked');
    // The name alone still changes (the settings page leaves a fixed handle out).
    const named = await owner.client.patch<BotReply>(`/api/bots/${bot.id}`, {
      name: 'Amazon Help',
    });
    expect(named.body).toMatchObject({ name: 'Amazon Help', handle: renamed.body.handle });
    // Pausing doesn't free it, and it can't step back to a draft to free it either.
    await owner.client.patch(`/api/bots/${bot.id}`, { status: 'paused' });
    const draft = await owner.client.patch(`/api/bots/${bot.id}`, { status: 'draft' });
    expect(draft.status).toBe(400);
    expect(draft.body.error).toBe('invalid_input');
  });

  it('changes settings and looks, and refuses bad values with a clear message', async () => {
    const bot = await newBot();
    const updated = await owner.client.patch<BotReply & { greeting: string; tone: string }>(
      `/api/bots/${bot.id}`,
      {
        name: 'Fee Helper',
        greeting: 'Hi! Ask me about fees.',
        tone: 'friendly',
        language: 'hi',
        fallbackContact: 'call 98xxxxxx10',
        skills: { handoff: true },
        appearance: { accentColor: '#0f766e', position: 'left' },
      },
    );
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      name: 'Fee Helper',
      greeting: 'Hi! Ask me about fees.',
      appearance: { accentColor: '#0f766e', position: 'left' },
    });
    const badColour = await owner.client.patch(`/api/bots/${bot.id}`, {
      appearance: { accentColor: 'red' },
    });
    expect(badColour.status).toBe(400);
    expect(badColour.body.message).toMatch(/colour/);
    const javascriptAvatar = await owner.client.patch(`/api/bots/${bot.id}`, {
      appearance: { avatarUrl: 'javascript:alert(1)' },
    });
    expect(javascriptAvatar.status).toBe(400);
    // Only start-from-scratch bots may answer from general knowledge (D-050).
    const ungrounded = await owner.client.patch(`/api/bots/${bot.id}`, { grounded: false });
    expect(ungrounded.body.error).toBe('general_knowledge_not_allowed');
  });

  it('deletes a bot: hidden, paused, content gone, Telegram disconnected (EC-Q06)', async () => {
    const bot = await newBot('qa', 'Short Lived');
    await owner.client.post(`/api/bots/${bot.id}/sources/text`, { title: 'About', text: 'Hours.' });
    const token = fakeBotToken(newBotId());
    expect(
      (await owner.client.post(`/api/bots/${bot.id}/channels/telegram`, { token })).status,
    ).toBe(201);
    // The bot is on the web too (Phase 3): a key, and an identity secret for logged-in users.
    const { webChat } = await import('@replyo/core');
    await webChat.createApiKey(h.db, tenantId, bot.id, { kind: 'publishable' });
    await webChat.rotateIdentitySecret(
      h.db,
      (await import('@replyo/crypto')).createLocalKeyring(new Map([[1, randomBytes(32)]])),
      tenantId,
      bot.id,
    );
    // Admins can't: deleting cuts off live chats (owners only).
    expect((await admin.client.delete(`/api/bots/${bot.id}`)).status).toBe(403);
    expect((await owner.client.delete(`/api/bots/${bot.id}`)).status).toBe(200);

    expect((await owner.client.get(`/api/bots/${bot.id}`)).status).toBe(404);
    const [row] = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.bots).where(eq(schema.bots.id, bot.id)),
    );
    expect(row).toMatchObject({ status: 'paused' });
    expect(row!.deletedAt).not.toBeNull();
    // The handle stays with the deleted bot: links already sent never lead to someone else.
    expect(row!.handle).toBe(bot.handle);
    expect(row!.fallbackContact).toBeNull();
    // Its keys stop working and nothing may sign for it any more (EC-Q06).
    const web = await withTenant(h.db, tenantId, async (tx) => ({
      liveKeys: await tx
        .select()
        .from(schema.apiKeys)
        .where(and(eq(schema.apiKeys.botId, bot.id), isNull(schema.apiKeys.revokedAt))),
      secrets: await tx
        .select()
        .from(schema.identitySecrets)
        .where(eq(schema.identitySecrets.botId, bot.id)),
    }));
    expect(web).toEqual({ liveKeys: [], secrets: [] });
    expect((await h.client().get(`/api/public/bots/${bot.handle}/privacy`)).status).toBe(404);
    const squatter = await owner.client.post('/api/bots', {
      name: 'Squatter',
      template: 'qa',
      handle: bot.handle,
    });
    expect(squatter.body.error).toBe('handle_taken');
    // A connect racing the delete can't bring the bot back to life.
    const { connectTelegramBot, TelegramConnectError } = await import('@replyo/core');
    await expect(
      connectTelegramBot({
        db: h.db,
        keyring: (await import('@replyo/crypto')).createLocalKeyring(
          new Map([[1, randomBytes(32)]]),
        ),
        telegramBaseUrl: h.telegram.baseUrl,
        tenantId,
        botId: bot.id,
        token: fakeBotToken(newBotId()),
        transport: 'polling',
        privacyUrl: 'http://localhost:3200/privacy',
      }),
    ).rejects.toBeInstanceOf(TelegramConnectError);
    const channels = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.channels).where(eq(schema.channels.botId, bot.id)),
    );
    expect(channels.every((c) => c.status === 'disconnected')).toBe(true);
    const sources = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.kbSources).where(eq(schema.kbSources.botId, bot.id)),
    );
    expect(sources).toHaveLength(0);
  });
});

describe('content', () => {
  it('saves text, Q&A pairs, files and websites, and queues each for reading', async () => {
    const bot = await newBot();
    const text = await owner.client.post<{ id: string; status: string }>(
      `/api/bots/${bot.id}/sources/text`,
      { title: 'Fees', text: 'The fee is 500 rupees a month.' },
    );
    expect(text.status).toBe(201);
    expect(text.body.status).toBe('pending');
    const job = await h.queues.ingest.getJob(`ingest_${text.body.id}_0`);
    expect(job?.data).toMatchObject({ tenantId, sourceId: text.body.id });

    const faq = await owner.client.post(`/api/bots/${bot.id}/sources/faqs`, {
      items: [{ question: 'Do you open on Sunday?', answer: 'No, Monday to Saturday.' }],
    });
    expect(faq.status).toBe(201);
    const faqs = await owner.client.get<{ faqs: { id: string; question: string }[] }>(
      `/api/bots/${bot.id}/faqs`,
    );
    expect(faqs.body.faqs.map((f) => f.question)).toEqual(['Do you open on Sunday?']);

    const pdf = await readFile(
      new URL('../../../../test/fixtures/knowledge/clinic.pdf', import.meta.url),
    );
    const file = await owner.client.send<{ title: string; kind: string }>(
      'POST',
      `/api/bots/${bot.id}/sources/file`,
      pdf,
      { 'x-file-name': encodeURIComponent('../../etc/clinic notes.pdf') },
    );
    expect(file.status).toBe(201);
    // The name is a label only, never a path (T-08).
    expect(file.body).toMatchObject({ kind: 'file', title: '.._.._etc_clinic notes.pdf' });

    const site = await owner.client.post(`/api/bots/${bot.id}/sources/website`, {
      url: 'https://example.com/help',
    });
    expect(site.status).toBe(201);
    const notASite = await owner.client.post(`/api/bots/${bot.id}/sources/website`, {
      url: 'ftp://example.com',
    });
    expect(notASite.status).toBe(400);

    const list = await owner.client.get<{ sources: { kind: string }[] }>(
      `/api/bots/${bot.id}/sources`,
    );
    expect(list.body.sources.map((s) => s.kind).sort()).toEqual(['faq', 'file', 'text', 'website']);
  });

  it('refuses files that are not what they claim, with a reason a person can act on', async () => {
    const bot = await newBot();
    const reply = await owner.client.send(
      'POST',
      `/api/bots/${bot.id}/sources/file`,
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]),
      { 'x-file-name': 'old.doc' },
    );
    expect(reply.status).toBe(400);
    expect(reply.body.message).toMatch(/\.docx or PDF/);
  });

  it('re-reads and removes a source, but only through its own bot', async () => {
    const bot = await newBot();
    const other = await newBot();
    const source = (
      await owner.client.post<{ id: string }>(`/api/bots/${bot.id}/sources/text`, {
        title: 'A',
        text: 'Alpha.',
      })
    ).body;
    expect(
      (await owner.client.post(`/api/bots/${other.id}/sources/${source.id}/resync`)).status,
    ).toBe(404);
    const resync = await owner.client.post<{ revision: number }>(
      `/api/bots/${bot.id}/sources/${source.id}/resync`,
    );
    expect(resync.body.revision).toBe(1);
    expect((await owner.client.delete(`/api/bots/${other.id}/sources/${source.id}`)).status).toBe(
      404,
    );
    expect((await owner.client.delete(`/api/bots/${bot.id}/sources/${source.id}`)).status).toBe(
      200,
    );
  });

  it('shows a website as read every week, with the pages that have gone since', async () => {
    const bot = await newBot();
    const site = await owner.client.post<{ id: string }>(`/api/bots/${bot.id}/sources/website`, {
      url: 'https://example.com/help',
    });
    expect(site.body).toMatchObject({ checkedWeekly: true, gonePages: { count: 0, pages: [] } });
    // The pages as reads would leave them: one still there, two gone (the newest first).
    const day = 86_400_000;
    await withTenant(h.db, tenantId, (tx) =>
      tx.insert(schema.kbPages).values([
        {
          tenantId,
          sourceId: site.body.id,
          url: 'https://example.com/help',
          fingerprint: 'a'.repeat(64),
          title: 'Help',
        },
        {
          tenantId,
          sourceId: site.body.id,
          url: 'https://example.com/help/older',
          fingerprint: 'b'.repeat(64),
          title: 'Older',
          status: 'gone',
          httpStatus: 410,
          goneAt: new Date(Date.now() - 2 * day),
        },
        {
          tenantId,
          sourceId: site.body.id,
          url: 'https://example.com/help/old',
          fingerprint: 'c'.repeat(64),
          title: 'Old',
          status: 'gone',
          httpStatus: 404,
          goneAt: new Date(Date.now() - day),
        },
      ]),
    );
    await owner.client.post(`/api/bots/${bot.id}/sources/text`, { title: 'Fees', text: '500.' });
    const list = await owner.client.get<{ sources: Record<string, unknown>[] }>(
      `/api/bots/${bot.id}/sources`,
    );
    expect(list.body.sources.find((s) => s.kind === 'website')).toMatchObject({
      checkedWeekly: true,
      gonePages: {
        count: 2,
        pages: [
          { url: 'https://example.com/help/old', httpStatus: 404 },
          { url: 'https://example.com/help/older', httpStatus: 410 },
        ],
      },
    });
    const text = list.body.sources.find((s) => s.kind === 'text');
    expect(text).not.toHaveProperty('checkedWeekly');
    expect(text).not.toHaveProperty('gonePages');
    // "Read again" answers with the same view.
    const again = await owner.client.post(`/api/bots/${bot.id}/sources/${site.body.id}/resync`);
    expect(again.body).toMatchObject({ status: 'pending', gonePages: { count: 2 } });
  });
});

describe('the gap list', () => {
  it('turns a question into a Q&A pair with "Add answer", or dismisses it', async () => {
    const bot = await newBot();
    const [first, second] = await withTenant(h.db, tenantId, (tx) =>
      tx
        .insert(schema.knowledgeGaps)
        .values([
          { tenantId, botId: bot.id, question: 'Is parking free?', queryEn: 'is parking free' },
          { tenantId, botId: bot.id, question: 'Do you sell gift cards?', queryEn: 'gift cards' },
        ])
        .returning(),
    );
    const gaps = await owner.client.get<{ gaps: { id: string }[] }>(`/api/bots/${bot.id}/gaps`);
    expect(gaps.body.gaps).toHaveLength(2);

    const answered = await owner.client.post<{ source: { kind: string } }>(
      `/api/bots/${bot.id}/gaps/${first!.id}/answer`,
      { answer: 'Yes, for two hours.' },
    );
    expect(answered.body.source.kind).toBe('faq');
    expect((await owner.client.post(`/api/bots/${bot.id}/gaps/${second!.id}/dismiss`)).status).toBe(
      200,
    );
    expect(
      (await owner.client.get<{ gaps: unknown[] }>(`/api/bots/${bot.id}/gaps`)).body.gaps,
    ).toHaveLength(0);
    const faqs = await owner.client.get<{ faqs: { answer: string }[] }>(`/api/bots/${bot.id}/faqs`);
    expect(faqs.body.faqs[0]?.answer).toBe('Yes, for two hours.');
  });
});

/** A Telegram chat with a few messages, written through RLS like the pipeline would. */
async function seedConversation(botId: string, name: string, texts: string[]) {
  return withTenant(h.db, tenantId, async (tx) => {
    const [channel] = await tx
      .insert(schema.channels)
      .values({
        tenantId,
        botId,
        type: 'telegram',
        displayName: '@seed_bot',
        status: 'disconnected',
      })
      .returning();
    const [contact] = await tx
      .insert(schema.contacts)
      .values({
        tenantId,
        channelId: channel!.id,
        externalId: String(Date.now()),
        displayName: name,
      })
      .returning();
    const [conversation] = await tx
      .insert(schema.conversations)
      .values({
        tenantId,
        channelId: channel!.id,
        botId,
        contactId: contact!.id,
        externalChatId: '1',
        lastMessageAt: new Date(),
      })
      .returning();
    for (const [i, text] of texts.entries()) {
      await tx.insert(schema.messages).values({
        tenantId,
        conversationId: conversation!.id,
        channelId: channel!.id,
        direction: i % 2 === 0 ? 'inbound' : 'outbound',
        author: i % 2 === 0 ? 'customer' : 'ai',
        text,
        status: i % 2 === 0 ? 'received' : 'sent',
        payload:
          i % 2 === 0
            ? {}
            : {
                buttons: [[{ text: 'Agree', callback_data: 'v1:consent:secretnonce' }]],
                sources: [{ title: 'Fees', url: 'https://example.com/fees' }],
              },
      });
    }
    return { conversationId: conversation!.id, contactId: contact!.id };
  });
}

describe('conversations', () => {
  it('lists, searches and pages through every chat, as plain text (EC-G07)', async () => {
    const bot = await newBot();
    const xss = '<img src=x onerror=alert(1)>';
    const { conversationId } = await seedConversation(bot.id, xss, [
      'What is 50% off?',
      'Half price!',
    ]);
    await seedConversation(bot.id, 'Ravi', ['Timings please', 'Nine to five.']);

    const all = await owner.client.get<{
      items: { id: string; contact: { displayName: string } }[];
    }>(`/api/conversations?botId=${bot.id}`);
    expect(all.body.items).toHaveLength(2);
    // Returned as the person wrote it; the browser shows it as text, never as HTML.
    expect(all.body.items.map((i) => i.contact.displayName)).toContain(xss);

    const percent = await owner.client.get<{ items: { id: string }[] }>(
      `/api/conversations?botId=${bot.id}&q=${encodeURIComponent('50%')}`,
    );
    expect(percent.body.items.map((i) => i.id)).toEqual([conversationId]);
    // "%" is a letter in a search, not a wildcard.
    const wildcard = await owner.client.get<{ items: unknown[] }>(
      `/api/conversations?botId=${bot.id}&q=${encodeURIComponent('%')}`,
    );
    expect(wildcard.body.items).toHaveLength(1);

    const firstPage = await owner.client.get<{ items: { id: string }[]; nextCursor: string }>(
      `/api/conversations?botId=${bot.id}&limit=1`,
    );
    expect(firstPage.body.items).toHaveLength(2); // the page size is the server's, not the URL's

    const messages = await owner.client.get<{ items: Record<string, unknown>[] }>(
      `/api/conversations/${conversationId}/messages`,
    );
    expect(messages.body.items.map((m) => m.text)).toEqual(['Half price!', 'What is 50% off?']);
    expect(messages.body.items[0]!.sources).toEqual([
      { title: 'Fees', url: 'https://example.com/fees' },
    ]);
    // Button data holds single-use nonces: never sent to the browser.
    expect(JSON.stringify(messages.body)).not.toContain('secretnonce');

    const agent = await h.member(tenantId, 'agent');
    expect((await agent.client.get(`/api/conversations/${conversationId}`)).status).toBe(200);
  });

  it('pages through chats whose times differ by less than a millisecond, missing none', async () => {
    const bot = await newBot();
    const ids: string[] = [];
    for (const name of ['Asha', 'Bilal', 'Chitra']) {
      ids.push((await seedConversation(bot.id, name, ['Hello'])).conversationId);
    }
    // PostgreSQL keeps microseconds: .123456, .123400 and .123000 share one millisecond.
    const times = [
      '2026-11-20 10:00:00.123456+00',
      '2026-11-20 10:00:00.1234+00',
      '2026-11-20 10:00:00.123+00',
    ];
    await withTenant(h.db, tenantId, async (tx) => {
      for (const [i, id] of ids.entries()) {
        await tx.execute(
          sql`UPDATE conversations SET last_message_at = ${times[i]}::timestamptz WHERE id = ${id}`,
        );
      }
    });
    const { listConversations } = await import('@replyo/core');
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listConversations(h.db, tenantId, {
        botId: bot.id,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(ids);
  });
});

describe('costs', () => {
  it('adds up AI costs per bot and day, conversations apart from reading content', async () => {
    const bot = await newBot();
    const { conversationId } = await seedConversation(bot.id, 'Cost', ['hi']);
    await withTenant(h.db, tenantId, (tx) =>
      tx.insert(schema.llmRuns).values([
        {
          tenantId,
          botId: bot.id,
          conversationId,
          purpose: 'reply',
          provider: 'openai',
          model: 'gpt-5-mini',
          costMicroUsd: 1_200,
          latencyMs: 900,
          outcome: 'replied',
        },
        {
          tenantId,
          botId: bot.id,
          conversationId,
          purpose: 'understand',
          provider: 'openai',
          model: 'gpt-5-nano',
          costMicroUsd: 300,
          latencyMs: 300,
          outcome: 'replied',
        },
        {
          tenantId,
          botId: bot.id,
          purpose: 'embed',
          provider: 'openai',
          model: 'text-embedding-3-small',
          costMicroUsd: 40,
          latencyMs: 100,
          outcome: 'replied',
        },
        {
          tenantId,
          botId: bot.id,
          conversationId,
          purpose: 'reply',
          provider: 'openai',
          model: 'mystery',
          costMicroUsd: null,
          latencyMs: 100,
          outcome: 'replied',
        },
      ]),
    );
    const reply = await owner.client.get<{
      timezone: string;
      days: {
        botId: string;
        conversationMicroUsd: number;
        contentMicroUsd: number;
        replies: number;
        unpricedCalls: number;
      }[];
      budgets: { botId: string; usedTodayMicroUsd: number; dailyBudgetMicroUsd: number }[];
    }>(`/api/costs?botId=${bot.id}`);
    expect(reply.body.timezone).toBe('Asia/Kolkata');
    expect(reply.body.days).toHaveLength(1);
    expect(reply.body.days[0]).toMatchObject({
      botId: bot.id,
      conversationMicroUsd: 1_500,
      contentMicroUsd: 40,
      replies: 2,
      unpricedCalls: 1,
    });
    expect(reply.body.budgets[0]).toMatchObject({
      usedTodayMicroUsd: 1_500,
      dailyBudgetMicroUsd: 2_000_000,
    });
    const agent = await h.member(tenantId, 'agent');
    expect((await agent.client.get('/api/costs')).status).toBe(403);
  });
});

describe('connecting Telegram (D-032, T-26)', () => {
  it('connects with the BotFather token, which never comes back or reaches the logs', async () => {
    const bot = await newBot();
    const botUserId = newBotId();
    const token = fakeBotToken(botUserId);
    const reply = await owner.client.post<{ username: string; link: string }>(
      `/api/bots/${bot.id}/channels/telegram`,
      { token },
    );
    expect(reply.status).toBe(201);
    expect(reply.body.link).toBe(`https://t.me/${reply.body.username}`);
    expect(JSON.stringify(reply.body)).not.toContain(token);

    const channels = await owner.client.get<{
      channels: { type: string; status: string; displayName: string }[];
    }>(`/api/bots/${bot.id}/channels`);
    expect(channels.body.channels).toEqual([
      expect.objectContaining({
        type: 'telegram',
        status: 'active',
        displayName: `@${reply.body.username}`,
      }),
    ]);
    // Stored only envelope-encrypted.
    const [stored] = await withTenant(h.db, tenantId, (tx) =>
      tx
        .select({ token: schema.telegramBots.tokenCiphertext })
        .from(schema.telegramBots)
        .where(eq(schema.telegramBots.botUserId, botUserId)),
    );
    expect(stored!.token!.toString('latin1')).not.toContain(token);
    // The bot's profile links to its own privacy page.
    const calls = h.telegram.fake
      .bot(botUserId)
      .calls.filter((c) => c.method === 'setMyDescription');
    expect(JSON.stringify(calls)).toContain(`/privacy/${bot.handle}`);

    // A bad token: a clear reason, still nothing in the logs.
    const bad = await owner.client.post(`/api/bots/${bot.id}/channels/telegram`, {
      token: `${token}!`,
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_token');
    expect(h.logLines.join('\n')).not.toContain(token.split(':')[1]!);

    const audit = await owner.client.get<{ entries: { action: string; details: object }[] }>(
      '/api/audit',
    );
    expect(JSON.stringify(audit.body)).not.toContain(token.split(':')[1]!);
  });

  it('is for owners only, and disconnects cleanly', async () => {
    const bot = await newBot();
    const token = fakeBotToken(newBotId());
    expect(
      (await admin.client.post(`/api/bots/${bot.id}/channels/telegram`, { token })).status,
    ).toBe(403);
    const connected = await owner.client.post<{ channelId: string }>(
      `/api/bots/${bot.id}/channels/telegram`,
      { token },
    );
    expect(
      (await owner.client.delete(`/api/bots/${bot.id}/channels/${connected.body.channelId}`))
        .status,
    ).toBe(200);
    const channels = await owner.client.get<{ channels: unknown[] }>(
      `/api/bots/${bot.id}/channels`,
    );
    expect(channels.body.channels).toEqual([]);
    expect(
      (await owner.client.delete(`/api/bots/${bot.id}/channels/${connected.body.channelId}`))
        .status,
    ).toBe(404);
  });
});

describe('connecting WhatsApp, bring-your-own (D-029)', () => {
  it('refuses start-from-scratch bots (EC-Q05, T-44)', async () => {
    const custom = await newBot('custom', 'Anything Bot');
    const reply = await owner.client.post(`/api/bots/${custom.id}/channels/whatsapp`, {
      phoneNumberId: newPhoneNumberId(),
      wabaId: '800000000009',
      accessToken: `fake-${randomBytes(16).toString('hex')}`,
      appSecret: randomBytes(16).toString('hex'),
    });
    expect(reply.status).toBe(400);
    expect(reply.body.error).toBe('whatsapp_not_allowed');
  });

  it('connects a Q&A bot and shows the verify token once', async () => {
    const bot = await newBot();
    const phoneNumberId = newPhoneNumberId();
    const reply = await owner.client.post<{ webhookUrl: string; verifyToken: string }>(
      `/api/bots/${bot.id}/channels/whatsapp`,
      {
        phoneNumberId,
        wabaId: `8${phoneNumberId}`,
        accessToken: `fake-${randomBytes(16).toString('hex')}`,
        appSecret: randomBytes(16).toString('hex'),
      },
    );
    expect(reply.status).toBe(201);
    expect(reply.body.webhookUrl).toMatch(/^http:\/\/127\.0\.0\.1:3201\/webhooks\/whatsapp\/t\//);
    expect(reply.body.verifyToken.length).toBeGreaterThan(20);
    const channels = await owner.client.get(`/api/bots/${bot.id}/channels`);
    expect(JSON.stringify(channels.body)).not.toContain(reply.body.verifyToken);
  });
});

it('never shows a deleted or unknown bot', async () => {
  expect((await owner.client.get(`/api/bots/${uuidv7()}/channels`)).status).toBe(404);
});
