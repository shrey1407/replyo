/**
 * The web as a channel (ARCHITECTURE §18.10), against real Postgres and Redis: keys, identity
 * secrets, sessions and who someone is (contract 1), and a web message going through the same
 * pipeline as Telegram's (contract 2) — saved once, answered by the AI turn, delivered as a live
 * event, shown as plain text.
 */
import { createHash } from 'node:crypto';
import { withTenant, type TenantTx } from '@replyo/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../../../test/harness.js';
import { createWebHarness, type WebHarness, type WebTestBot } from '../../../test/web.js';
import { verifiedIdentityOf, webChat } from '../src/index.js';

let w: WebHarness;
let shop: WebTestBot;
let n = 0;
const visitor = () =>
  `visitor-id-${createHash('sha256')
    .update(String((n += 1)))
    .digest('hex')
    .slice(0, 16)}`;
const clientId = () => `c-${Date.now()}-${(n += 1)}`;

beforeAll(async () => {
  w = await createWebHarness();
  shop = await w.bot({ name: 'Kurta Corner', identity: true });
});
afterAll(async () => {
  await w.close();
});

const query = <T>(tenantId: string, work: (tx: TenantTx) => Promise<T>) =>
  withTenant(w.harness.db, tenantId, work);

async function session(identity: webChat.WebIdentity = { kind: 'visitor', visitorId: visitor() }) {
  return webChat.startWebSession(w.harness.db, {
    tenantId: shop.tenantId,
    botId: shop.botId,
    identity,
    origin: 'https://shop.example',
  });
}

async function say(started: webChat.StartedWebSession, text: string, id = clientId()) {
  const [contact] = await query(shop.tenantId, (tx) =>
    tx.select().from(schema.contacts).where(eq(schema.contacts.id, started.contactId)),
  );
  const recorded = await webChat.recordWebMessage(w.harness.db, {
    tenantId: shop.tenantId,
    channelId: started.channelId,
    sender: contact!,
    clientMessageId: id,
    text,
  });
  if (recorded.status === 'malformed') throw new Error('malformed');
  return recorded;
}

describe('API keys', () => {
  it('finds a live key by its hash, never stores a secret key, and stops a revoked one', async () => {
    const secret = await webChat.createApiKey(w.harness.db, shop.tenantId, shop.botId, {
      kind: 'secret',
      name: 'Order server',
    });
    expect(secret.key).toMatch(/^sk_[A-Za-z0-9_-]{32}$/);
    expect(secret.info).toMatchObject({
      kind: 'secret',
      name: 'Order server',
      publishableKey: null,
    });
    expect(secret.info.label).toBe(`sk_…${secret.key.slice(-4)}`);
    const rows = await query(shop.tenantId, (tx) => tx.select().from(schema.apiKeys));
    expect(JSON.stringify(rows)).not.toContain(secret.key);

    await expect(webChat.resolveApiKey(w.pool, secret.key)).resolves.toMatchObject({
      tenantId: shop.tenantId,
      botId: shop.botId,
      kind: 'secret',
      allowedOrigins: ['https://shop.example'],
    });
    // A key one character off. Not always "…x": a random key ends in "x" one time in 64, and
    // then the "wrong" key is the right one (CI's first run on GitHub hit exactly that).
    const wrong = `${secret.key.slice(0, -1)}${secret.key.endsWith('x') ? 'y' : 'x'}`;
    expect(wrong).not.toBe(secret.key);
    await expect(webChat.resolveApiKey(w.pool, wrong)).resolves.toBeUndefined();
    await webChat.revokeApiKey(w.harness.db, shop.tenantId, shop.botId, secret.info.id);
    await expect(webChat.resolveApiKey(w.pool, secret.key)).resolves.toBeUndefined();
  });

  it('lets a bot have five working keys of a kind at most: revoke one to make another', async () => {
    const bot = await w.bot();
    const make = (kind: 'secret' | 'publishable') =>
      webChat.createApiKey(w.harness.db, bot.tenantId, bot.botId, { kind });
    // The harness made one of each already.
    const made = [];
    for (let i = 1; i < webChat.MAX_ACTIVE_KEYS; i += 1) made.push(await make('secret'));
    await expect(make('secret')).rejects.toMatchObject({ code: 'too_many_keys' });
    // Each kind counts on its own.
    await expect(make('publishable')).resolves.toMatchObject({ info: { kind: 'publishable' } });
    await webChat.revokeApiKey(w.harness.db, bot.tenantId, bot.botId, made[0]!.info.id);
    await expect(make('secret')).resolves.toMatchObject({ info: { kind: 'secret' } });
    // Two at once can't both take the last place.
    await webChat.revokeApiKey(w.harness.db, bot.tenantId, bot.botId, made[1]!.info.id);
    const raced = await Promise.allSettled([make('secret'), make('secret')]);
    expect(raced.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('keeps publishable keys, which are public, for the snippet', async () => {
    const keys = await webChat.listApiKeys(w.harness.db, shop.tenantId, shop.botId);
    const publishable = keys.find((k) => k.kind === 'publishable');
    expect(publishable?.publishableKey).toBe(shop.publishableKey);
  });
});

describe('identity secrets', () => {
  it('keeps the previous secret working for 10 minutes after a rotation, or not at all', async () => {
    const bot = await w.bot({ identity: true });
    const live = () =>
      query(bot.tenantId, (tx) => webChat.liveIdentitySecrets(tx, w.deps.keyring, bot.botId));
    await expect(live()).resolves.toEqual([bot.identitySecret]);
    const second = await webChat.rotateIdentitySecret(
      w.harness.db,
      w.deps.keyring,
      bot.tenantId,
      bot.botId,
    );
    await expect(live()).resolves.toEqual([second.secret, bot.identitySecret]);
    const third = await webChat.rotateIdentitySecret(
      w.harness.db,
      w.deps.keyring,
      bot.tenantId,
      bot.botId,
      {
        graceMs: 0,
      },
    );
    await expect(live()).resolves.toEqual([third.secret]);
    // Stored only encrypted, bound to its row (D-044).
    const rows = await query(bot.tenantId, (tx) => tx.select().from(schema.identitySecrets));
    expect(JSON.stringify(rows)).not.toContain(third.secret);
  });
});

describe('sessions and who someone is (contract 1)', () => {
  it('starts an anonymous visitor on the bot’s web channel, created by the first chat', async () => {
    const started = await session();
    const [channel] = await query(shop.tenantId, (tx) =>
      tx.select().from(schema.channels).where(eq(schema.channels.id, started.channelId)),
    );
    expect(channel).toMatchObject({ type: 'web', status: 'active', botId: shop.botId });
    const resolved = await webChat.resolveWebSession(w.pool, started.token);
    expect(resolved).toMatchObject({
      tenantId: shop.tenantId,
      conversationId: started.conversationId,
      origin: 'https://shop.example',
    });
    const [contact] = await query(shop.tenantId, (tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.id, started.contactId)),
    );
    expect(contact!.externalId).toMatch(/^visitor:/);
    expect(verifiedIdentityOf(contact!)).toEqual({});
    // Only the token's hash is kept.
    const rows = await query(shop.tenantId, (tx) => tx.select().from(schema.webSessions));
    expect(JSON.stringify(rows)).not.toContain(started.token);
  });

  it("saves a signed user's phone and email as verified, and follows each new token", async () => {
    const user = {
      id: `u-${clientId()}`,
      email: 'asha@example.com',
      phone: '+919812345678',
      name: 'Asha',
    };
    const first = await session({ kind: 'user', user });
    const contactOf = async (id: string) =>
      (
        await query(shop.tenantId, (tx) =>
          tx.select().from(schema.contacts).where(eq(schema.contacts.id, id)),
        )
      )[0]!;
    expect(verifiedIdentityOf(await contactOf(first.contactId))).toEqual({
      userId: user.id,
      email: 'asha@example.com',
      phoneE164: '+919812345678',
    });
    // Another device, same user: the same conversation (the history follows them).
    const second = await session({ kind: 'user', user: { id: user.id, email: user.email } });
    expect(second.conversationId).toBe(first.conversationId);
    // The newest token no longer carries the phone: it's no longer trusted.
    expect(verifiedIdentityOf(await contactOf(second.contactId))).toEqual({
      userId: user.id,
      email: 'asha@example.com',
    });
    expect((await contactOf(second.contactId)).displayName).toBe('Asha');
  });

  it('ends a session when it expires, or when its key is revoked', async () => {
    const short = await webChat.startWebSession(w.harness.db, {
      tenantId: shop.tenantId,
      botId: shop.botId,
      identity: { kind: 'visitor', visitorId: visitor() },
      // Expired a minute ago, not 1 ms ago: the expiry is set by this machine's clock and
      // checked by Postgres's, and those can be a few milliseconds apart (Colima's VM runs
      // ~11 ms behind the Mac). Real sessions last days, so the app itself doesn't care.
      ttlMs: -60_000,
    });
    await expect(webChat.resolveWebSession(w.pool, short.token)).resolves.toBeUndefined();

    const bot = await w.bot();
    const key = await webChat.resolveApiKey(w.pool, bot.publishableKey);
    const keyed = await webChat.startWebSession(w.harness.db, {
      tenantId: bot.tenantId,
      botId: bot.botId,
      identity: { kind: 'visitor', visitorId: visitor() },
      apiKeyId: key!.keyId,
    });
    await expect(webChat.resolveWebSession(w.pool, keyed.token)).resolves.toBeDefined();
    await webChat.revokeApiKey(w.harness.db, bot.tenantId, bot.botId, key!.keyId);
    await expect(webChat.resolveWebSession(w.pool, keyed.token)).resolves.toBeUndefined();
  });

  it("creates one web channel when a new bot's first chats arrive at once (EC-R61)", async () => {
    const bot = await w.bot();
    const started = await Promise.all(
      Array.from({ length: 5 }, () =>
        webChat.startWebSession(w.harness.db, {
          tenantId: bot.tenantId,
          botId: bot.botId,
          identity: { kind: 'visitor', visitorId: visitor() },
        }),
      ),
    );
    expect(new Set(started.map((s) => s.channelId)).size).toBe(1);
  });

  it('refuses new chats while the owner has the web chat switched off', async () => {
    const bot = await w.bot();
    await webChat.setWebChatEnabled(w.harness.db, bot.tenantId, bot.botId, false);
    await expect(
      webChat.startWebSession(w.harness.db, {
        tenantId: bot.tenantId,
        botId: bot.botId,
        identity: { kind: 'visitor', visitorId: visitor() },
      }),
    ).rejects.toMatchObject({ code: 'web_chat_off' });
    await webChat.setWebChatEnabled(w.harness.db, bot.tenantId, bot.botId, true);
  });

  it("refuses allowed origins that aren't origins", async () => {
    await expect(
      webChat.updateWebOrigins(w.harness.db, shop.tenantId, shop.botId, {
        add: ['https://shop.example/checkout'],
      }),
    ).rejects.toMatchObject({ code: 'invalid_origin' });
    await expect(
      webChat.updateWebOrigins(w.harness.db, shop.tenantId, shop.botId, {
        add: ['HTTPS://Blog.Shop.Example/'],
      }),
    ).resolves.toEqual(['https://shop.example', 'https://blog.shop.example']);
    await webChat.updateWebOrigins(w.harness.db, shop.tenantId, shop.botId, {
      remove: ['https://blog.shop.example'],
    });
  });
});

describe('a web message takes the same path as a webhook (contract 2)', () => {
  it('is saved once, answered by the AI turn, delivered as a live event, shown as plain text', async () => {
    const started = await session();
    const target = { tenantId: shop.tenantId, conversationId: started.conversationId };
    const id = clientId();
    const first = await say(started, 'Do you have <b>cotton</b> kurtas?', id);
    expect(first.status).toBe('saved');
    // The same client ID again (a retry after a timeout): one event (EC-R03).
    const again = await say(started, 'Do you have <b>cotton</b> kurtas?', id);
    expect(again).toMatchObject({
      status: 'duplicate',
      eventId: first.status === 'saved' ? first.eventId : '',
    });

    const result = await w.work(shop.tenantId, first.status === 'saved' ? first.eventId : '');
    expect(result.ai[0]).toMatchObject({ status: 'replied' });

    const events = await w.reader.after(target, '0-0');
    const types = events.map((e) => e.event.type);
    // The visitor's own message (for their other tabs), "typing…" on and off, then the reply.
    expect(types).toEqual(['message', 'typing', 'typing', 'message']);
    expect(events[1]!.event).toEqual({ type: 'typing', typing: true });
    expect(events[2]!.event).toEqual({ type: 'typing', typing: false });

    const history = await webChat.webHistory(w.harness.db, shop.tenantId, started.conversationId);
    expect(history.messages.map((m) => m.author)).toEqual(['bot', 'visitor']);
    expect(history.messages[1]).toMatchObject({
      text: 'Do you have <b>cotton</b> kurtas?',
      clientMessageId: id,
    });
    const reply = history.messages[0]!;
    expect(reply.text).toMatch(/^\(mock AI\)/);
    // What the visitor typed comes back as text, never as markup (T-35).
    const [stored] = await query(shop.tenantId, (tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, reply.id)),
    );
    expect(stored).toMatchObject({ status: 'sent', author: 'ai' });
    expect(stored!.providerMessageId).toBe(`${started.conversationId}:${events[3]!.id}`);
    await expect(
      webChat.webMessageById(w.harness.db, shop.tenantId, started.conversationId, reply.id),
    ).resolves.toEqual(reply);
    // A live stream catching up reads a whole batch at once — this conversation's only.
    const other = await session();
    const batch = await webChat.webMessagesById(w.harness.db, shop.tenantId, other.conversationId, [
      reply.id,
      history.messages[1]!.id,
    ]);
    expect(batch.size).toBe(0);
    const mine = await webChat.webMessagesById(
      w.harness.db,
      shop.tenantId,
      started.conversationId,
      history.messages.map((m) => m.id),
    );
    expect(mine).toEqual(new Map(history.messages.map((m) => [m.id, m])));
  });

  it('pages through the history, newest first', async () => {
    const started = await session();
    for (const text of ['one', 'two', 'three']) {
      const recorded = await say(started, text);
      await w.work(shop.tenantId, recorded.status === 'saved' ? recorded.eventId : '');
    }
    const page = await webChat.webHistory(w.harness.db, shop.tenantId, started.conversationId, {
      limit: 4,
    });
    expect(page.hasMore).toBe(true);
    const rest = await webChat.webHistory(w.harness.db, shop.tenantId, started.conversationId, {
      before: page.messages.at(-1)!.id,
      limit: 10,
    });
    expect(rest.hasMore).toBe(false);
    expect(
      [...page.messages, ...rest.messages].filter((m) => m.author === 'visitor').map((m) => m.text),
    ).toEqual(['three', 'two', 'one']);
  });

  it('honours STOP and START like WhatsApp does (EC-P13)', async () => {
    const started = await session();
    const stop = await say(started, 'STOP');
    const stopped = await w.work(shop.tenantId, stop.status === 'saved' ? stop.eventId : '');
    expect(stopped.aiTurns).toEqual([]);
    const [contact] = await query(shop.tenantId, (tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.id, started.contactId)),
    );
    expect(contact!.optedOutAt).not.toBeNull();
    const optOuts = await query(shop.tenantId, (tx) =>
      tx.select().from(schema.optOuts).where(eq(schema.optOuts.channelType, 'web')),
    );
    expect(optOuts.length).toBeGreaterThan(0);

    const ignored = await say(started, 'hello?');
    expect(
      (await w.work(shop.tenantId, ignored.status === 'saved' ? ignored.eventId : '')).aiTurns,
    ).toEqual([]);

    const start = await say(started, 'START');
    await w.work(shop.tenantId, start.status === 'saved' ? start.eventId : '');
    const history = await webChat.webHistory(w.harness.db, shop.tenantId, started.conversationId);
    const replies = history.messages.filter((m) => m.author === 'bot').map((m) => m.text);
    expect(replies.at(-1)).toMatch(/Send START to turn them back on/);
    expect(replies[0]).not.toMatch(/<|&lt;/);
  });

  it('shows the sources an answer used (contract 3), and nothing the visitor may not see', async () => {
    const started = await session();
    const [conversation] = await query(shop.tenantId, (tx) =>
      tx
        .select()
        .from(schema.conversations)
        .where(and(eq(schema.conversations.id, started.conversationId))),
    );
    const message = webChat.toWebMessage({
      id: 'm1',
      direction: 'outbound',
      author: 'ai',
      purpose: 'conversation',
      text: 'See <a href="https://shop.example/returns">returns</a>',
      payload: {
        parse_mode: 'HTML',
        sources: [
          { title: 'Returns policy', url: 'https://shop.example/returns', page: 2 },
          { title: 'Bad link', url: 'javascript:alert(1)' },
          { nope: true },
        ],
        buttons: [[{ text: 'x', callback_data: 'v1:consent:secret-nonce' }]],
        internal: 'never shown',
      },
      providerMessageId: null,
      status: 'sent',
      createdAt: conversation!.createdAt,
    });
    expect(message).toEqual({
      id: 'm1',
      author: 'bot',
      text: 'See returns: https://shop.example/returns',
      createdAt: conversation!.createdAt.toISOString(),
      payload: {
        sources: [
          { title: 'Returns policy', url: 'https://shop.example/returns', page: 2 },
          { title: 'Bad link' },
        ],
        // The AI's own answer: the visitor may rate it 👍/👎 (D-112).
        rateable: true,
      },
    });
    for (const status of ['queued', 'failed', 'cancelled'] as const) {
      expect(
        webChat.toWebMessage({
          id: 'm2',
          direction: 'outbound',
          author: 'ai',
          purpose: 'conversation',
          text: 'draft',
          payload: {},
          providerMessageId: null,
          status,
          createdAt: new Date(),
        }),
      ).toBeUndefined();
    }
  });
});
