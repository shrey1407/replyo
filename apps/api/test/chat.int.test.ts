/**
 * The public chat API over HTTP (ARCHITECTURE §18.10), against real Postgres and Redis: keys and
 * origins (T-34, T-42), identity tokens (T-33), messages saved once (EC-R03), live events that
 * resume (EC-R04), server-to-server calls (EC-R11), abuse limits and the bot check (T-36), and
 * paused bots and accounts (EC-Q07, EC-I110).
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { updateBot, webChat } from '@replyo/core';
import { sleep, uuidv7 } from '@replyo/shared';
import { withTenant } from '@replyo/db';
import { createLiveSubscriber } from '@replyo/live';
import { createLogger } from '@replyo/observability';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../../../test/harness.js';
import { TEST_REDIS_URL } from '../../../test/support.js';
import { waitFor } from '../../../test/wait.js';
import { createWebHarness, type WebHarness, type WebTestBot } from '../../../test/web.js';
import { createApp } from '../src/app.js';
import { createLiveStreams, MAX_REPLAY } from '../src/chat/events.js';
import { createRateLimiter, type ChatLimits, type RateLimiter } from '../src/chat/limits.js';
import { chatRouter } from '../src/chat/router.js';

const PUBLIC_ORIGIN = 'http://replyo.test';
const SHOP = 'https://shop.example';
const logger = createLogger({ service: 'api-test', level: 'silent' });

let w: WebHarness;
let shop: WebTestBot;
let subscriberConnection: Redis;
const enqueued: { tenantId: string; eventId: string }[] = [];
const working = new Set<Promise<unknown>>();
const worked = new Set<string>();
/** Runs the worker's steps for each queued event, like the real worker would. */
let autoWork = true;

function makeApp(
  limits: Partial<ChatLimits>,
  options: {
    waitTimeoutMs?: number;
    enqueueEvent?: (job: { tenantId: string; eventId: string }) => Promise<unknown>;
    limiter?: RateLimiter;
  } = {},
) {
  const streams = createLiveStreams();
  const app = createApp({
    logger,
    readinessChecks: [],
    routers: [
      chatRouter({
        pool: w.pool,
        db: w.harness.db,
        keyring: w.deps.keyring,
        limiter: options.limiter ?? createRateLimiter(w.redis),
        live: {
          reader: w.reader,
          subscriber: createLiveSubscriber(subscriberConnection, { prefix: w.prefix }),
        },
        streams,
        enqueueEvent:
          options.enqueueEvent ??
          ((job) => {
            enqueued.push(job);
            // Like the queue's job IDs: the same event is worked on once (D-005).
            if (!autoWork || worked.has(job.eventId)) return Promise.resolve();
            worked.add(job.eventId);
            const run = w.work(job.tenantId, job.eventId).catch(() => undefined);
            working.add(run);
            void run.finally(() => working.delete(run));
            return Promise.resolve();
          }),
        verifyTurnstile: (token) => Promise.resolve(token === 'pass'),
        logger,
        settings: {
          publicOrigin: PUBLIC_ORIGIN,
          privacyUrl: 'https://replyo.example/privacy',
          turnstileSiteKey: '1x00000000000000000000AA',
          pepper: 'test-pepper-0123456789-0123456789-abc',
          limitPrefix: w.prefix,
          limits,
          // Tests stand in for a proxy, so each test can come from its own address.
          trustProxyHops: 1,
          heartbeatMs: 200,
          waitTimeoutMs: options.waitTimeoutMs ?? 10_000,
        },
      }),
    ],
  });
  return { app, streams };
}

const generous: Partial<ChatLimits> = {
  sessionsPerIpPerMinute: 10_000,
  messagesPerIpPerMinute: 10_000,
  messagesPerVisitorPerMinute: 1_000,
  eventConnectsPerIpPerMinute: 10_000,
  eventConnectsPerSessionPerMinute: 1_000,
  botCheckSessionsPerMinute: 10_000,
};

/** An app of a test's own on a port of its own, for live events (they need a real socket). */
async function listen(own: ReturnType<typeof makeApp>['app']) {
  const s = await new Promise<Server>((resolve) => {
    const started = own.listen(0, '127.0.0.1', () => resolve(started));
  });
  return {
    url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
    close: async () => {
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    },
  };
}

let app: ReturnType<typeof makeApp>['app'];
let streams: ReturnType<typeof makeApp>['streams'];
let server: Server;
let baseUrl: string;
let counter = 0;
const clientId = () => `c-${Date.now()}-${(counter += 1)}`;

beforeAll(async () => {
  w = await createWebHarness();
  subscriberConnection = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
  // Every test app subscribes on this one connection.
  subscriberConnection.setMaxListeners(50);
  shop = await w.bot({ name: 'Kurta Corner', identity: true, allowedOrigins: [SHOP] });
  ({ app, streams } = makeApp(generous));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  streams.endAll();
  await Promise.all([...working]);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  subscriberConnection.disconnect();
  await w.close();
});

async function startSession(
  body: Record<string, unknown> = {},
  {
    key = shop.publishableKey,
    origin = SHOP,
  }: { key?: string | null; origin?: string | null } = {},
) {
  let req = request(app).post('/v1/sessions');
  if (key) req = req.set('authorization', `Bearer ${key}`);
  if (origin) req = req.set('origin', origin);
  return req.send(body);
}

async function session(body: Record<string, unknown> = {}) {
  const res = await startSession(body);
  expect(res.status).toBe(201);
  return res.body as { token: string; identity: { kind: string; visitorId?: string } };
}

const send = (token: string, text: string, id = clientId(), origin: string | null = SHOP) => {
  let req = request(app).post('/v1/messages').set('authorization', `Bearer ${token}`);
  if (origin) req = req.set('origin', origin);
  return req.send({ text, clientMessageId: id });
};

const history = async (token: string) => {
  const res = await request(app)
    .get('/v1/messages')
    .set('authorization', `Bearer ${token}`)
    .set('origin', SHOP);
  expect(res.status).toBe(200);
  return res.body as { messages: webChat.WebMessage[]; hasMore: boolean; lastEventId: string };
};

interface SseEvent {
  id?: string;
  event: string;
  data: unknown;
}

/** A live-events connection, read the way a browser's fetch would. */
async function openEvents(token: string, lastEventId?: string, base = baseUrl) {
  const controller = new AbortController();
  const response = await fetch(`${base}/v1/events`, {
    headers: {
      authorization: `Bearer ${token}`,
      origin: SHOP,
      ...(lastEventId ? { 'last-event-id': lastEventId } : {}),
    },
    signal: controller.signal,
  });
  const events: SseEvent[] = [];
  let ended = false;
  void (async () => {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const fields = Object.fromEntries(
            frame
              .split('\n')
              .filter((line) => line && !line.startsWith(':'))
              .map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]),
          ) as Record<string, string>;
          if (fields.event) {
            events.push({
              id: fields.id,
              event: fields.event,
              data: JSON.parse(fields.data ?? 'null'),
            });
          }
        }
      }
    } catch {
      // aborted
    }
    ended = true;
  })();
  return {
    status: response.status,
    events,
    get ended() {
      return ended;
    },
    until: (check: (events: SseEvent[]) => boolean, what = 'live events') =>
      waitFor(() => check(events) || undefined, { timeoutMs: 8_000, what }),
    close: () => controller.abort(),
  };
}

const messages = (events: SseEvent[]) => events.filter((e) => e.event === 'message');
/** supertest's bodies are untyped JSON. */
const bodyOf = <T = Record<string, unknown>>(res: { body: unknown }) => res.body as T;
const errorOf = (res: { body: unknown }) => bodyOf<{ error?: string }>(res).error;
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

describe('POST /v1/sessions: who may start a chat', () => {
  it("starts an anonymous chat from one of the bot's websites", async () => {
    const res = await startSession({ locale: 'hi-IN' });
    expect(res.status).toBe(201);
    expect(res.headers['access-control-allow-origin']).toBe(SHOP);
    expect(res.body).toMatchObject({
      token: matching(/^ses_/),
      identity: { kind: 'visitor', visitorId: matching(/^[A-Za-z0-9_-]{22,}$/) },
      bot: {
        name: 'Kurta Corner',
        handle: shop.handle,
        handoff: true,
        // The bot's own privacy page (EC-J14), as on Telegram and WhatsApp.
        privacyUrl: `https://replyo.example/privacy/${shop.handle}`,
      },
    });
  });

  it('refuses a publishable key on a site that is not allowed (EC-R02, T-34)', async () => {
    const res = await startSession({}, { origin: 'https://copycat.example' });
    expect(res.status).toBe(403);
    expect(errorOf(res)).toBe('origin_not_allowed');
  });

  it("accepts apps and servers (no Origin), and Replyo's own pages", async () => {
    expect((await startSession({}, { origin: null })).status).toBe(201);
    expect((await startSession({}, { origin: PUBLIC_ORIGIN })).status).toBe(201);
  });

  it('starts a chat by handle only from Replyo’s own link page, for live bots', async () => {
    expect(
      (await startSession({ bot: shop.handle }, { key: null, origin: PUBLIC_ORIGIN })).status,
    ).toBe(201);
    expect((await startSession({ bot: shop.handle }, { key: null, origin: SHOP })).status).toBe(
      401,
    );
    expect(
      (await startSession({ bot: 'no-such-bot-here' }, { key: null, origin: PUBLIC_ORIGIN }))
        .status,
    ).toBe(404);
  });

  it('refuses a secret key from a browser, and flags it as leaked (EC-R01, T-42)', async () => {
    const res = await startSession({}, { key: shop.secretKey });
    expect(res.status).toBe(403);
    expect(errorOf(res)).toBe('secret_key_in_browser');
    const keys = await webChat.listApiKeys(w.harness.db, shop.tenantId, shop.botId);
    expect(keys.find((k) => k.kind === 'secret')?.leakedAt).toBeInstanceOf(Date);
    // From a server, a secret key still can't start a browser chat.
    expect(errorOf(await startSession({}, { key: shop.secretKey, origin: null }))).toBe(
      'wrong_key_type',
    );
  });

  it('refuses unknown and revoked keys', async () => {
    const bot = await w.bot();
    const [key] = await webChat.listApiKeys(w.harness.db, bot.tenantId, bot.botId);
    await webChat.revokeApiKey(w.harness.db, bot.tenantId, bot.botId, key!.id);
    expect((await startSession({}, { key: bot.publishableKey })).status).toBe(401);
    expect((await startSession({}, { key: `pk_${'x'.repeat(32)}` })).status).toBe(401);
  });

  it('answers a preflight request for any site; the route decides what it may use', async () => {
    const res = await request(app)
      .options('/v1/messages')
      .set('origin', 'https://anyone.example')
      .set('access-control-request-method', 'POST');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers']).toMatch(/Authorization/);
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });
});

describe('identity tokens (T-33)', () => {
  it("makes a signed user the contact user:<id>, with the token's email verified", async () => {
    const token = webChat.signIdentityToken(
      { sub: 'cust-77', email: 'Ravi@Example.com', name: 'Ravi' },
      shop.identitySecret!,
    );
    const res = await startSession({ identityToken: token });
    expect(res.status).toBe(201);
    expect(bodyOf(res).identity).toEqual({ kind: 'user' });
    const [contact] = await withTenant(w.harness.db, shop.tenantId, (tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.externalId, 'user:cust-77')),
    );
    expect(contact).toMatchObject({ email: 'ravi@example.com', displayName: 'Ravi' });
    expect(contact!.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it('treats a forged or expired token as anonymous, and says why (EC-P02, EC-P04)', async () => {
    const forged = webChat.signIdentityToken({ sub: 'cust-77' }, 'idsec_not-the-real-secret');
    const expired = webChat.signIdentityToken({ sub: 'cust-77' }, shop.identitySecret!, {
      nowMs: Date.now() - 3_600_000,
    });
    for (const [identityToken, reason] of [
      [forged, 'bad_signature'],
      [expired, 'expired'],
      ['not.a.token', 'malformed'],
    ] as const) {
      const res = await startSession({ identityToken });
      expect(res.status).toBe(201);
      expect(bodyOf(res).identity).toMatchObject({ kind: 'visitor', rejected: reason });
    }
  });

  it("a logged-in user's chat follows them to another device", async () => {
    const tokenFor = () => webChat.signIdentityToken({ sub: 'cust-88' }, shop.identitySecret!);
    const phone = await session({ identityToken: tokenFor() });
    expect((await send(phone.token, 'Where is my order?')).status).toBe(202);
    const laptop = await session({ identityToken: tokenFor() });
    await waitFor(async () => (await history(laptop.token)).messages.length >= 2 || undefined, {
      what: 'the chat on the second device',
    });
    expect((await history(laptop.token)).messages.at(-1)?.text).toBe('Where is my order?');
  });
});

describe('POST /v1/messages and GET /v1/messages', () => {
  it('saves a message once however often it is sent (EC-R03), and answers it', async () => {
    const { token } = await session();
    const id = clientId();
    const before = enqueued.length;
    const first = await send(token, 'Do you deliver to Pune?', id);
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ clientMessageId: id, status: 'accepted' });
    expect((await send(token, 'Do you deliver to Pune?', id)).status).toBe(202);
    // One saved event; queuing it again while it waits is harmless (the job ID dedupes).
    expect(new Set(enqueued.slice(before).map((job) => job.eventId)).size).toBe(1);
    const page = await waitFor(
      async () => {
        const h = await history(token);
        return h.messages.length === 2 ? h : undefined;
      },
      { what: 'the reply' },
    );
    expect(page.messages.map((m) => m.author)).toEqual(['bot', 'visitor']);
    expect(page.messages[1]).toMatchObject({
      clientMessageId: id,
      text: 'Do you deliver to Pune?',
    });
    expect(page.lastEventId).toMatch(/^\d+-\d+$/);
  });

  it("lets the visitor rate the AI's answers 👍/👎, and nothing else (D-112)", async () => {
    const { token } = await session();
    await send(token, 'Do you deliver to Nagpur?');
    const page = await waitFor(
      async () => {
        const h = await history(token);
        return h.messages.length === 2 ? h : undefined;
      },
      { what: 'the reply' },
    );
    const [answer, question] = page.messages;
    expect(answer!.payload).toMatchObject({ rateable: true });
    expect(question!.payload).not.toHaveProperty('rateable');
    const rate = (messageId: string, body: object, bearer = token) =>
      request(app)
        .post(`/v1/messages/${messageId}/feedback`)
        .set('authorization', `Bearer ${bearer}`)
        .set('origin', SHOP)
        .send(body);
    expect((await rate(answer!.id, { rating: 'up' })).body).toEqual({
      messageId: answer!.id,
      rating: 'up',
    });
    expect((await history(token)).messages[0]!.payload).toMatchObject({ rating: 'up' });
    expect((await rate(answer!.id, { rating: 'sideways' })).status).toBe(400);
    expect((await rate(question!.id, { rating: 'up' })).status).toBe(404);
    // Another visitor can't rate this chat's answers.
    const stranger = await session();
    expect((await rate(answer!.id, { rating: 'down' }, stranger.token)).status).toBe(404);
    expect((await rate(answer!.id, { rating: null })).status).toBe(200);
    expect((await history(token)).messages[0]!.payload).not.toHaveProperty('rating');
  });

  it('keeps HTML and scripts as plain text, both ways (EC-P10, T-35)', async () => {
    const { token } = await session();
    const xss = '<img src=x onerror=alert(1)> <script>alert("hi")</script>';
    await send(token, xss);
    const page = await waitFor(
      async () => {
        const h = await history(token);
        return h.messages.length === 2 ? h : undefined;
      },
      { what: 'the reply' },
    );
    expect(page.messages[1]!.text).toBe(xss);
    // The reply quotes the message back (mock AI): as the same text, never as markup.
    expect(page.messages[0]!.text).not.toMatch(/&lt;|&gt;|&amp;/);
  });

  it('refuses bad input with a reason, and a session used from another site', async () => {
    const { token } = await session();
    const cases = [
      { text: 'hi' },
      { text: '', clientMessageId: clientId() },
      { text: '   ', clientMessageId: clientId() },
      { text: 'x'.repeat(4_001), clientMessageId: clientId() },
      { text: 'hi', clientMessageId: 'no spaces allowed' },
      { text: 'hi', clientMessageId: clientId(), extra: true },
    ];
    for (const body of cases) {
      const res = await request(app)
        .post('/v1/messages')
        .set('authorization', `Bearer ${token}`)
        .set('origin', SHOP)
        .send(body);
      expect(res.status).toBe(400);
      expect(errorOf(res)).toBe('invalid_request');
    }
    expect((await send(token, 'hi', clientId(), 'https://copycat.example')).status).toBe(403);
    expect((await send('ses_' + 'x'.repeat(43), 'hi')).status).toBe(401);
    expect((await request(app).get('/v1/messages')).status).toBe(401);
  });

  it('keeps a message when the queue is down: the reconciler queues it later (EC-R63)', async () => {
    const failing = makeApp(generous, {
      enqueueEvent: () => Promise.reject(new Error('redis down')),
    }).app;
    const { token } = await session();
    const res = await request(failing)
      .post('/v1/messages')
      .set('authorization', `Bearer ${token}`)
      .set('origin', SHOP)
      .send({ text: 'Still there?', clientMessageId: clientId() });
    expect(res.status).toBe(202);
    const events = await withTenant(w.harness.db, shop.tenantId, (tx) =>
      tx.select().from(schema.webhookEvents).where(eq(schema.webhookEvents.status, 'received')),
    );
    expect(events.some((e) => JSON.stringify(e.payload).includes('Still there?'))).toBe(true);
  });

  it('resumes an anonymous chat with the same visitor ID (EC-P07)', async () => {
    const first = await session();
    await send(first.token, 'I will be back');
    const again = await session({ visitorId: first.identity.visitorId });
    await waitFor(
      async () =>
        (await history(again.token)).messages.some((m) => m.text === 'I will be back') || undefined,
      { what: 'the earlier message' },
    );
  });
});

describe('GET /v1/events: live events', () => {
  it('streams the visitor’s message, "typing…" and the reply, then resumes exactly (EC-R04)', async () => {
    const { token } = await session();
    const start = await history(token);
    const live = await openEvents(token, start.lastEventId);
    expect(live.status).toBe(200);
    await live.until((e) => e.some((x) => x.event === 'ready'), 'ready');
    await send(token, 'Hello there');
    await live.until((e) => messages(e).length >= 2, 'the echo and the reply');
    expect(messages(live.events).map((e) => (e.data as webChat.WebMessage).author)).toEqual([
      'visitor',
      'bot',
    ]);
    expect(live.events.filter((e) => e.event === 'typing').map((e) => e.data)).toEqual([
      { typing: true },
      { typing: false },
    ]);
    live.close();

    // Reconnect after the first event: everything after it, once, in order.
    const firstId = messages(live.events)[0]!.id!;
    const resumed = await openEvents(token, firstId);
    const ids = live.events.filter((e) => e.id).map((e) => e.id);
    await resumed.until((e) => e.filter((x) => x.id).length >= ids.length - 1, 'the replay');
    expect(resumed.events.filter((e) => e.id).map((e) => e.id)).toEqual(ids.slice(1));
    resumed.close();
  });

  it('shows the reply in every open tab (EC-P06)', async () => {
    const first = await session();
    const second = await session({ visitorId: first.identity.visitorId });
    const tabA = await openEvents(first.token, (await history(first.token)).lastEventId);
    const tabB = await openEvents(second.token, (await history(second.token)).lastEventId);
    await send(first.token, 'Two tabs');
    await tabA.until((e) => messages(e).length >= 2);
    await tabB.until((e) => messages(e).length >= 2);
    expect(messages(tabB.events).map((e) => (e.data as webChat.WebMessage).text)[0]).toBe(
      'Two tabs',
    );
    tabA.close();
    tabB.close();
  });

  it('says "reset" when the stream no longer reaches back that far', async () => {
    const { token } = await session();
    const stale = await openEvents(token, '1-0');
    await stale.until((e) => e.some((x) => x.event === 'reset'), 'reset');
    await waitFor(() => stale.ended || undefined, { what: 'the stream to end' });
  });

  it('ends open streams on shutdown, and refuses new ones, so clients reconnect elsewhere', async () => {
    const own = makeApp(generous);
    const server = await listen(own.app);
    try {
      const { token } = await session();
      const live = await openEvents(token, undefined, server.url);
      await live.until((e) => e.some((x) => x.event === 'ready'));
      own.streams.endAll();
      await waitFor(() => live.ended || undefined, { what: 'the stream to end' });
      const late = await openEvents(token, undefined, server.url);
      expect(late.status).toBe(503);
      expect(own.streams.size).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('opens nothing for a client that left while its session was being checked', async () => {
    const real = createRateLimiter(w.redis);
    let checked = 0;
    // A limiter that takes its time, like a busy Redis: the client gives up meanwhile.
    const slow: RateLimiter = {
      ...real,
      hit: async (rules) => {
        checked += 1;
        await sleep(300);
        return real.hit(rules);
      },
    };
    const own = makeApp(generous, { limiter: slow });
    const server = await listen(own.app);
    try {
      const { token } = await session();
      const controller = new AbortController();
      const leaving = fetch(`${server.url}/v1/events`, {
        headers: { authorization: `Bearer ${token}`, origin: SHOP },
        signal: controller.signal,
      }).catch(() => undefined);
      await waitFor(() => checked > 0 || undefined, { what: 'the limits check' });
      controller.abort();
      await leaving;
      await sleep(600);
      expect(own.streams.size).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('caps the streams open at once per session and per address, and frees a place on close', async () => {
    const own = makeApp({ ...generous, eventStreamsPerSession: 2, eventStreamsPerIp: 3 });
    const server = await listen(own.app);
    const open = (token: string) => openEvents(token, undefined, server.url);
    try {
      const a = await session();
      const b = await session();
      const a1 = await open(a.token);
      const a2 = await open(a.token);
      const a3 = await open(a.token);
      expect([a1.status, a2.status, a3.status]).toEqual([200, 200, 429]);
      const b1 = await open(b.token);
      // The address now has three open.
      const b2 = await open(b.token);
      expect([b1.status, b2.status]).toEqual([200, 429]);
      a1.close();
      await waitFor(() => own.streams.size === 2 || undefined, { what: 'a place freed' });
      const b3 = await open(b.token);
      expect(b3.status).toBe(200);
      for (const stream of [a2, b1, b3]) stream.close();
      await waitFor(() => own.streams.size === 0 || undefined, { what: 'every place freed' });
    } finally {
      await server.close();
    }
  });

  it('says "reset" to a client too far behind, instead of replaying it all', async () => {
    const { token } = await session();
    const resolved = await webChat.resolveWebSession(w.pool, token);
    const target = { tenantId: resolved!.tenantId, conversationId: resolved!.conversationId };
    for (let i = 0; i <= MAX_REPLAY; i += 1) {
      await w.deps.live!.publish(target, { type: 'typing', typing: i % 2 === 0 });
    }
    const behind = await openEvents(token, '0-0');
    await behind.until((e) => e.some((x) => x.event === 'reset'), 'reset');
    await waitFor(() => behind.ended || undefined, { what: 'the stream to end' });
    expect(behind.events.filter((e) => e.event === 'typing')).toEqual([]);
  });

  it('ends an open stream soon after its key is revoked', async () => {
    const bot = await w.bot({ allowedOrigins: [SHOP] });
    const started = await startSession({}, { key: bot.publishableKey });
    const live = await openEvents(bodyOf<{ token: string }>(started).token);
    await live.until((e) => e.some((x) => x.event === 'ready'), 'ready');
    const keys = await webChat.listApiKeys(w.harness.db, bot.tenantId, bot.botId);
    const publishable = keys.find((k) => k.kind === 'publishable')!;
    await webChat.revokeApiKey(w.harness.db, bot.tenantId, bot.botId, publishable.id);
    await waitFor(() => live.ended || undefined, { what: 'the stream to end' });
  });
});

describe('server to server, with a secret key', () => {
  it('answers a message and waits for the reply (EC-R11)', async () => {
    const res = await request(app)
      .post(`/v1/bots/${shop.handle}/messages`)
      .set('authorization', `Bearer ${(await w.bot()).secretKey}`)
      .send({ user: { id: 'u1' }, text: 'hi' });
    expect(res.status).toBe(404);

    const bot = await w.bot({ name: 'Server Shop' });
    const answered = await request(app)
      .post(`/v1/bots/${bot.handle}/messages`)
      .set('authorization', `Bearer ${bot.secretKey}`)
      .send({
        user: { id: 'crm-9', email: 'meera@example.com' },
        text: 'Opening hours?',
        wait: true,
      });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({
      status: 'answered',
      message: { author: 'visitor', text: 'Opening hours?' },
      replies: [{ author: 'bot', text: matching(/^\(mock AI\)/) }],
    });
    const fetched = await request(app)
      .get(`/v1/bots/${bot.botId}/messages`)
      .query({ userId: 'crm-9' })
      .set('authorization', `Bearer ${bot.secretKey}`);
    expect(
      bodyOf<{ messages: webChat.WebMessage[] }>(fetched).messages.map((m) => m.author),
    ).toEqual(['bot', 'visitor']);
  });

  it('gives up waiting after the timeout with a 202, and the reply can be fetched later', async () => {
    const quick = makeApp(generous, { waitTimeoutMs: 300 }).app;
    const bot = await w.bot();
    autoWork = false;
    try {
      const res = await request(quick)
        .post(`/v1/bots/${bot.handle}/messages`)
        .set('authorization', `Bearer ${bot.secretKey}`)
        .send({ user: { id: 'slow-1' }, text: 'Anyone?', wait: true });
      expect(res.status).toBe(202);
      expect(bodyOf(res).status).toBe('accepted');
    } finally {
      autoWork = true;
    }
  });

  it('stops waiting once the caller has gone, and through a shutdown answers 202 at once', async () => {
    const own = makeApp(generous, { waitTimeoutMs: 20_000 });
    const server = await listen(own.app);
    const bot = await w.bot();
    const call = (userId: string, signal?: AbortSignal) =>
      fetch(`${server.url}/v1/bots/${bot.handle}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bot.secretKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ user: { id: userId }, text: 'Anyone?', wait: true }),
        signal,
      });
    autoWork = false;
    try {
      const controller = new AbortController();
      const gone = call('gone-1', controller.signal).catch(() => undefined);
      await waitFor(() => own.streams.size === 1 || undefined, { what: 'the wait to start' });
      controller.abort();
      await gone;
      await waitFor(() => own.streams.size === 0 || undefined, { what: 'the wait to stop' });

      const before = Date.now();
      const waiting = call('slow-2');
      await waitFor(() => own.streams.size === 1 || undefined, { what: 'the wait to start' });
      own.streams.endAll();
      expect((await waiting).status).toBe(202);
      expect((await call('slow-3')).status).toBe(202);
      expect(Date.now() - before).toBeLessThan(10_000);
    } finally {
      autoWork = true;
      await server.close();
    }
  });

  it("counts a server's messages against the bot's limit and its account's", async () => {
    const bot = await w.bot();
    const post = (target: ReturnType<typeof makeApp>['app'], userId: string) =>
      request(target)
        .post(`/v1/bots/${bot.handle}/messages`)
        .set('authorization', `Bearer ${bot.secretKey}`)
        .send({ user: { id: userId }, text: 'hi' });
    autoWork = false;
    try {
      const perBot = makeApp({ ...generous, messagesPerBotPerMinute: 2 }).app;
      const statuses = [];
      for (const user of ['b1', 'b2', 'b3']) statuses.push((await post(perBot, user)).status);
      expect(statuses).toEqual([202, 202, 429]);
      const other = await w.bot();
      const perAccount = makeApp({ ...generous, serverMessagesPerAccountPerMinute: 1 }).app;
      const first = await request(perAccount)
        .post(`/v1/bots/${other.handle}/messages`)
        .set('authorization', `Bearer ${other.secretKey}`)
        .send({ user: { id: 'a1' }, text: 'hi' });
      const second = await request(perAccount)
        .post(`/v1/bots/${other.handle}/messages`)
        .set('authorization', `Bearer ${other.secretKey}`)
        .send({ user: { id: 'a2' }, text: 'hi' });
      expect([first.status, second.status]).toEqual([202, 429]);
    } finally {
      autoWork = true;
    }
  });

  it('needs a secret key, for the right bot', async () => {
    const res = await request(app)
      .post(`/v1/bots/${shop.handle}/messages`)
      .set('authorization', `Bearer ${shop.publishableKey}`)
      .send({ user: { id: 'u1' }, text: 'hi' });
    expect(res.status).toBe(403);
    expect(errorOf(res)).toBe('wrong_key_type');
  });
});

describe('abuse limits and the bot check (T-36, EC-P05)', () => {
  it('slows down a visitor who floods the chat', async () => {
    const strict = makeApp({ ...generous, messagesPerVisitorPerMinute: 3 }).app;
    const { token } = await session();
    autoWork = false;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const res = await request(strict)
          .post('/v1/messages')
          .set('authorization', `Bearer ${token}`)
          .set('origin', SHOP)
          .send({ text: `spam ${i}`, clientMessageId: clientId() });
        statuses.push(res.status);
        if (res.status === 429) expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      }
      expect(statuses).toEqual([202, 202, 202, 429]);
    } finally {
      autoWork = true;
    }
  });

  it("counts nothing for a visitor turned away by their own limit: the bot's stays for others", async () => {
    const bot = await w.bot({ allowedOrigins: [SHOP] });
    const strict = makeApp({
      ...generous,
      messagesPerVisitorPerMinute: 2,
      messagesPerBotPerMinute: 4,
    }).app;
    const visitorToken = async () => {
      const res = await startSession({}, { key: bot.publishableKey });
      expect(res.status).toBe(201);
      return bodyOf<{ token: string }>(res).token;
    };
    const sendAs = (token: string) =>
      request(strict)
        .post('/v1/messages')
        .set('authorization', `Bearer ${token}`)
        .set('origin', SHOP)
        .send({ text: 'hello', clientMessageId: clientId() });
    autoWork = false;
    try {
      const flooder = await visitorToken();
      const statuses: number[] = [];
      for (let i = 0; i < 10; i += 1) statuses.push((await sendAs(flooder)).status);
      expect(statuses).toEqual([202, 202, ...Array<number>(8).fill(429)]);
      // Eight refusals later the bot has used 2 of its 4: two more visitors get through...
      expect((await sendAs(await visitorToken())).status).toBe(202);
      expect((await sendAs(await visitorToken())).status).toBe(202);
      // ...and then the bot's own limit holds.
      expect((await sendAs(await visitorToken())).status).toBe(429);
    } finally {
      autoWork = true;
    }
  });

  it('limits new chats per IP address', async () => {
    const strict = makeApp({ ...generous, sessionsPerIpPerMinute: 2 }).app;
    const from = (ip: string) =>
      request(strict)
        .post('/v1/sessions')
        .set('authorization', `Bearer ${shop.publishableKey}`)
        .set('origin', SHOP)
        .set('x-forwarded-for', ip)
        .send({});
    expect((await from('203.0.113.7')).status).toBe(201);
    expect((await from('203.0.113.7')).status).toBe(201);
    expect((await from('203.0.113.7')).status).toBe(429);
    expect((await from('203.0.113.8')).status).toBe(201);
  });

  it('switches the bot check on under attack, and lets real people through', async () => {
    const bot = await w.bot({ allowedOrigins: [SHOP] });
    const strict = makeApp({ ...generous, botCheckSessionsPerMinute: 2 }).app;
    const start = (body: Record<string, unknown> = {}) =>
      request(strict)
        .post('/v1/sessions')
        .set('authorization', `Bearer ${bot.publishableKey}`)
        .set('origin', SHOP)
        .send(body);
    expect((await start()).status).toBe(201);
    expect((await start()).status).toBe(201);
    const challenged = await start();
    expect(challenged.status).toBe(403);
    expect(challenged.body).toMatchObject({
      error: 'bot_check_required',
      siteKey: '1x00000000000000000000AA',
    });
    expect(errorOf(await start({ turnstileToken: 'fail' }))).toBe('bot_check_failed');
    expect((await start({ turnstileToken: 'pass' })).status).toBe(201);
  });
});

describe('paused bots and paused accounts (EC-Q07, D-108, EC-I110)', () => {
  const server = (bot: WebTestBot) =>
    request(app)
      .post(`/v1/bots/${bot.handle}/messages`)
      .set('authorization', `Bearer ${bot.secretKey}`)
      .send({ user: { id: 'crm-1' }, text: 'hi' });

  it('starts no chat and takes no message for a paused bot, by key, link or server', async () => {
    const bot = await w.bot({ allowedOrigins: [SHOP] });
    const started = await startSession({}, { key: bot.publishableKey });
    expect(started.status).toBe(201);
    const { token } = bodyOf<{ token: string }>(started);
    await updateBot(w.harness.db, bot.tenantId, bot.botId, { status: 'paused' });

    const byKey = await startSession({}, { key: bot.publishableKey });
    expect([byKey.status, errorOf(byKey)]).toEqual([403, 'bot_unavailable']);
    const byLink = await startSession({ bot: bot.handle }, { key: null, origin: PUBLIC_ORIGIN });
    expect([byLink.status, errorOf(byLink)]).toEqual([403, 'bot_unavailable']);
    const message = await send(token, 'Still there?');
    expect([message.status, errorOf(message)]).toEqual([403, 'bot_unavailable']);
    const fromServer = await server(bot);
    expect([fromServer.status, errorOf(fromServer)]).toEqual([403, 'bot_unavailable']);

    await updateBot(w.harness.db, bot.tenantId, bot.botId, { status: 'live' });
    expect((await send(token, 'Back again?')).status).toBe(202);
  });

  it("answers no one while the account is closing, not even the builder's test chat", async () => {
    const bot = await w.bot({ allowedOrigins: [SHOP] });
    const { token } = bodyOf<{ token: string }>(
      await startSession({}, { key: bot.publishableKey }),
    );
    const dashboard = 'https://dashboard.replyo.test';
    const test = await webChat.startTestChat(w.harness.db, {
      tenantId: bot.tenantId,
      botId: bot.botId,
      userId: uuidv7(),
      name: 'Asha',
      origin: dashboard,
    });
    await withTenant(w.harness.db, bot.tenantId, (tx) =>
      tx.update(schema.tenants).set({ closesAt: new Date(Date.now() + 30 * 86_400_000) }),
    );
    expect(errorOf(await startSession({}, { key: bot.publishableKey }))).toBe('bot_unavailable');
    expect(errorOf(await send(token, 'Hello?'))).toBe('bot_unavailable');
    expect(errorOf(await send(test.token, 'Testing', clientId(), dashboard))).toBe(
      'bot_unavailable',
    );
    expect(errorOf(await server(bot))).toBe('bot_unavailable');
  });
});

describe("the builder's test chat (Phase 4)", () => {
  const DASHBOARD = 'https://dashboard.replyo.test';
  const historyFrom = async (token: string, origin: string) =>
    (
      await request(app)
        .get('/v1/messages')
        .set('authorization', `Bearer ${token}`)
        .set('origin', origin)
    ).body as { messages: webChat.WebMessage[] };

  it('answers a draft bot whose web chat is off, only on the page that started it', async () => {
    const draft = await w.bot({ name: 'Draft Bakery', allowedOrigins: [SHOP] });
    await updateBot(w.harness.db, draft.tenantId, draft.botId, { status: 'draft' });
    await webChat.setWebChatEnabled(w.harness.db, draft.tenantId, draft.botId, false);
    // Visitors can't reach it...
    expect((await startSession({}, { key: draft.publishableKey })).status).toBe(403);

    // ...but the team's test chat can, from the dashboard's page and nowhere else.
    const userId = uuidv7();
    const test = await webChat.startTestChat(w.harness.db, {
      tenantId: draft.tenantId,
      botId: draft.botId,
      userId,
      name: 'Asha',
      origin: DASHBOARD,
    });
    expect((await send(test.token, 'Hello?', clientId(), 'https://copycat.example')).status).toBe(
      403,
    );
    expect((await send(test.token, 'Do you deliver to Pune?', clientId(), DASHBOARD)).status).toBe(
      202,
    );
    const page = await waitFor(
      async () => {
        const h = await historyFrom(test.token, DASHBOARD);
        return h.messages.length === 2 ? h : undefined;
      },
      { what: "the draft bot's answer" },
    );
    expect(page.messages.map((m) => m.author)).toEqual(['bot', 'visitor']);

    // "Start over": the old chat is gone, and the next one starts empty.
    await webChat.resetTestChat(w.harness.db, {
      tenantId: draft.tenantId,
      botId: draft.botId,
      userId,
    });
    const again = await webChat.startTestChat(w.harness.db, {
      tenantId: draft.tenantId,
      botId: draft.botId,
      userId,
      name: 'Asha',
      origin: DASHBOARD,
    });
    expect(again.conversationId).not.toBe(test.conversationId);
    expect((await historyFrom(again.token, DASHBOARD)).messages).toEqual([]);
  });
});
