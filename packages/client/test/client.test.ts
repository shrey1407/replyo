/**
 * @replyo/client against a fake chat API: sessions, history, live events that resume, sending
 * with retries and an offline queue, identity changes and the bot check (EC-R03 – EC-R10,
 * EC-P07, EC-P12).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  createReplyoClient,
  createSseParser,
  memoryStorage,
  type ChatState,
  type ReplyoClient,
  type SseEvent,
  type StorageLike,
} from '../src/index.js';
import { FakeChatApi } from './fake-api.js';

const API = 'https://api.replyo.test';
const KEY = `pk_${'k'.repeat(32)}`;
const clients: ReplyoClient[] = [];

function makeClient(
  api: FakeChatApi,
  options: Partial<Parameters<typeof createReplyoClient>[0]> = {},
) {
  const client = createReplyoClient({
    apiUrl: API,
    publishableKey: KEY,
    fetch: api.fetch,
    storage: memoryStorage(),
    timing: { retryBaseMs: 10, retryMaxMs: 50, pollMs: 20, typingMs: 200 },
    ...options,
  });
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.destroy();
});

async function until(client: ReplyoClient, check: (state: ChatState) => boolean, what = 'state') {
  const deadline = Date.now() + 3_000;
  while (!check(client.getState())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(client.getState())}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return client.getState();
}

const texts = (state: ChatState) => state.messages.map((m) => `${m.author}:${m.text}`);

describe('starting a chat', () => {
  it('starts a session, loads the history and goes live', async () => {
    const api = new FakeChatApi();
    api.add({ author: 'visitor', text: 'Earlier question' });
    api.add({ author: 'bot', text: 'Earlier answer' });
    const client = makeClient(api, { locale: 'hi-IN' });
    expect(client.getState().status).toBe('idle');
    expect(api.requests).toHaveLength(0); // nothing happens before start()
    await client.start();
    const state = await until(client, (s) => s.connection === 'live', 'live');
    expect(state).toMatchObject({
      status: 'ready',
      identity: 'visitor',
      bot: { name: 'Kurta Corner' },
    });
    expect(texts(state)).toEqual(['visitor:Earlier question', 'bot:Earlier answer']);
    expect(api.requests[0]).toMatchObject({
      method: 'POST',
      path: '/v1/sessions',
      body: { locale: 'hi-IN' },
      headers: { authorization: `Bearer ${KEY}` },
    });
  });

  it('resumes an anonymous chat in the same browser without a new session (EC-P07)', async () => {
    const api = new FakeChatApi();
    const storage = memoryStorage();
    const first = makeClient(api, { storage });
    await first.start();
    first.destroy();
    const second = makeClient(api, { storage });
    await second.start();
    expect(api.requestsTo('POST', '/v1/sessions')).toHaveLength(1);
    expect(second.getState().bot?.name).toBe('Kurta Corner');
  });

  it("chats on a session the app's own server started, asking again when it ends", async () => {
    const api = new FakeChatApi({ autoReply: true });
    const storage = memoryStorage();
    let started = 0;
    const client = makeClient(api, {
      publishableKey: undefined,
      storage,
      getSession: () => {
        started += 1;
        const token = `ses_${String(started).repeat(43).slice(0, 43)}`;
        api.validTokens.add(token);
        return Promise.resolve({
          token,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          bot: api.bot,
        });
      },
    });
    await client.start();
    await until(client, (s) => s.connection === 'live', 'live');
    expect(client.getState()).toMatchObject({ status: 'ready', bot: { name: 'Kurta Corner' } });
    // No key, and the client never started a session itself.
    expect(api.requestsTo('POST', '/v1/sessions')).toHaveLength(0);
    expect(storage.getItem('replyo:server-session:session')).toBeNull();

    // The session ends: the client asks the app's server for a new one and resends.
    api.validTokens.clear();
    client.send('Is it on?');
    await until(client, (s) => texts(s).some((t) => t.endsWith('You said: Is it on?')), 'reply');
    expect(started).toBe(2);
  });

  it('refuses a secret key, and needs an API address', () => {
    const api = new FakeChatApi();
    expect(() => makeClient(api, { publishableKey: `sk_${'x'.repeat(32)}` })).toThrow(/secret key/);
    expect(() => makeClient(api, { apiUrl: '' })).toThrow(/apiUrl/);
  });
});

describe('sending', () => {
  it('shows a message at once, then the saved copy, "typing…" and the reply', async () => {
    const api = new FakeChatApi({ autoReply: true });
    const client = makeClient(api);
    await client.start();
    await until(client, (s) => s.connection === 'live');
    const typing: boolean[] = [];
    client.subscribe(() => {
      const now = client.getState().isTyping;
      if (typing.at(-1) !== now) typing.push(now);
    });
    const local = client.send('  Do you ship to Pune?  ');
    expect(local).toMatchObject({
      author: 'visitor',
      text: 'Do you ship to Pune?',
      status: 'sending',
    });
    expect(client.getState().messages.at(-1)?.id).toBe(local.id);
    const state = await until(client, (s) => s.messages.length === 2, 'the reply');
    expect(texts(state)).toEqual([
      'visitor:Do you ship to Pune?',
      'bot:(mock AI) You said: Do you ship to Pune?',
    ]);
    expect(state.messages[0]).toMatchObject({
      clientMessageId: local.clientMessageId,
      status: 'sent',
    });
    expect(state.messages[0]!.id).not.toMatch(/^local:/);
    expect(typing).toEqual(expect.arrayContaining([true, false]));
    expect(state.isTyping).toBe(false);
  });

  it('keeps a message while offline and sends it once, with the same ID, when back (EC-R05)', async () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    await client.start();
    api.online = false;
    const local = client.send('Are you open today?');
    await until(client, (s) => s.messages.at(-1)?.status === 'pending', 'pending');
    api.online = true;
    globalThis.dispatchEvent?.(new Event('online'));
    await until(client, (s) => s.messages.at(-1)?.status === 'sent', 'sent');
    const sends = api.requestsTo('POST', '/v1/messages');
    const ids = new Set(sends.map((r) => r.body?.clientMessageId));
    expect(ids).toEqual(new Set([local.clientMessageId]));
    expect(api.messages.filter((m) => m.clientMessageId === local.clientMessageId)).toHaveLength(1);
  });

  it('retries a busy service, and gives up (visibly) on a refused message', async () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    await client.start();
    api.forced.set('/v1/messages', [
      { status: 503, body: { error: 'internal_error' } },
      { status: 429, body: { error: 'rate_limited' }, headers: { 'retry-after': '0' } },
    ]);
    client.send('first');
    await until(client, (s) => s.messages.at(-1)?.status === 'sent', 'sent after retries');
    expect(api.requestsTo('POST', '/v1/messages')).toHaveLength(3);

    api.forced.set('/v1/messages', [
      { status: 403, body: { error: 'web_chat_off', message: 'off' } },
    ]);
    const refused = client.send('second');
    const state = await until(client, (s) => s.messages.at(-1)?.status === 'failed', 'failed');
    expect(state.error?.code).toBe('web_chat_off');
    client.retry(refused.clientMessageId!);
    await until(client, (s) => s.messages.at(-1)?.status === 'sent', 'sent on retry');
  });

  it('starts a new session when the old one has ended, and resends the same message', async () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    await client.start();
    api.validTokens.clear();
    const local = client.send('still there?');
    await until(client, (s) => s.messages.at(-1)?.status === 'sent');
    expect(api.requestsTo('POST', '/v1/sessions')).toHaveLength(2);
    const sends = api.requestsTo('POST', '/v1/messages');
    expect(sends.every((r) => r.body?.clientMessageId === local.clientMessageId)).toBe(true);
  });

  it('refuses empty and overlong messages before sending anything', () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    expect(() => client.send('   ')).toThrow(/empty/);
    expect(() => client.send('x'.repeat(4_001))).toThrow(/4000/);
  });
});

describe('live events', () => {
  it('resumes after a dropped connection: nothing missed, nothing twice (EC-R04)', async () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    await client.start();
    await until(client, (s) => s.connection === 'live');
    api.reply('one');
    await until(client, (s) => s.messages.length === 1);
    api.endStreams(); // the server restarts
    api.reply('two'); // sent while we were away
    const state = await until(
      client,
      (s) => s.messages.length === 2 && s.connection === 'live',
      'resume',
    );
    expect(texts(state)).toEqual(['bot:one', 'bot:two']);
    const reconnect = api.requestsTo('GET', '/v1/events').at(-1)!;
    expect(reconnect.headers['last-event-id']).toBe(api.log[0]!.id);
  });

  it('reloads the history when the server no longer has its position', async () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    await client.start();
    await until(client, (s) => s.connection === 'live');
    api.reply('kept in the database');
    await until(client, (s) => s.messages.length === 1);
    // While the client is away, Redis forgets everything it had.
    api.endStreams();
    api.log.splice(0);
    api.emit('typing', { typing: false });
    const historyLoads = api.requestsTo('GET', '/v1/messages').length;
    await until(
      client,
      () => api.requestsTo('GET', '/v1/messages').length > historyLoads,
      'a reload',
    );
    expect(texts(client.getState())).toEqual(['bot:kept in the database']);
  });

  it('falls back to checking the history when it cannot stream', async () => {
    const api = new FakeChatApi();
    api.streaming = false;
    const client = makeClient(api);
    await client.start();
    await until(client, (s) => s.connection === 'polling');
    api.add({ author: 'bot', text: 'polled' });
    await until(client, (s) => s.messages.some((m) => m.text === 'polled'));
  });

  it('ignores event types and payload fields it does not know (contract 3)', async () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    await client.start();
    await until(client, (s) => s.connection === 'live');
    api.emit('future-event', { anything: true });
    api.reply('with extras', {
      sources: [{ title: 'Returns', url: 'https://shop.example/r' }],
      cards: [1],
    });
    const state = await until(client, (s) => s.messages.length === 1);
    expect(state.messages[0]!.payload).toEqual({
      sources: [{ title: 'Returns', url: 'https://shop.example/r' }],
      cards: [1],
    });
  });

  it('hides "typing…" by itself if the end never comes', async () => {
    const api = new FakeChatApi();
    const client = makeClient(api);
    await client.start();
    await until(client, (s) => s.connection === 'live');
    api.emit('typing', { typing: true });
    await until(client, (s) => s.isTyping);
    await until(client, (s) => !s.isTyping, 'typing to fade');
  });
});

describe('who is chatting', () => {
  const token = (sub: string, n = 1) =>
    `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ sub, n })).replace(/=+$/, '')}.sig`;

  it('asks the app for a fresh token when the old one is refused (EC-R10)', async () => {
    const api = new FakeChatApi();
    const fresh = token('u1', 2);
    api.goodIdentityTokens.add(fresh);
    let asked = 0;
    const client = makeClient(api, {
      identityToken: token('u1', 1),
      getIdentityToken: () => {
        asked += 1;
        return fresh;
      },
    });
    await client.start();
    expect(asked).toBe(1);
    expect(client.getState().identity).toBe('user');
    expect(api.requestsTo('POST', '/v1/sessions').map((r) => r.body?.identityToken)).toEqual([
      token('u1', 1),
      fresh,
    ]);
  });

  it('keeps the chat when the same user refreshes their token, and clears it for someone else (EC-P12)', async () => {
    const api = new FakeChatApi();
    const asha = token('asha', 1);
    api.goodIdentityTokens.add(asha);
    const client = makeClient(api, { identityToken: asha });
    await client.start();
    await until(client, (s) => s.connection === 'live');
    api.reply('Your order shipped');
    await until(client, (s) => s.messages.length === 1);

    const refreshed = token('asha', 2);
    api.goodIdentityTokens.add(refreshed);
    await client.identify(refreshed);
    expect(texts(client.getState())).toEqual(['bot:Your order shipped']);

    const ravi = token('ravi', 1);
    api.goodIdentityTokens.add(ravi);
    api.messages.splice(0);
    await client.identify(ravi);
    expect(client.getState().messages).toEqual([]);
    expect(api.requestsTo('POST', '/v1/sessions').at(-1)?.body?.identityToken).toBe(ravi);
  });

  it('gives a logged-out device a new anonymous visitor', async () => {
    const api = new FakeChatApi();
    const storage: StorageLike = memoryStorage();
    const client = makeClient(api, { storage });
    await client.start();
    const firstVisitor = storage.getItem(`replyo:${KEY}:visitor`);
    const user = token('meera');
    api.goodIdentityTokens.add(user);
    await client.identify(user);
    await client.identify(null);
    expect(api.requestsTo('POST', '/v1/sessions').at(-1)?.body?.visitorId).toBeUndefined();
    expect(storage.getItem(`replyo:${KEY}:visitor`)).not.toBe(firstVisitor);
  });
});

describe('the bot check', () => {
  it('asks for Turnstile when the bot is under attack, then starts with the token', async () => {
    const api = new FakeChatApi();
    api.forced.set('/v1/sessions', [
      {
        status: 403,
        body: {
          error: 'bot_check_required',
          message: 'Confirm',
          siteKey: '1x00000000000000000000AA',
        },
      },
    ]);
    const client = makeClient(api);
    await client.start();
    expect(client.getState()).toMatchObject({
      status: 'error',
      botCheck: { siteKey: '1x00000000000000000000AA' },
    });
    await client.solveBotCheck('XXXX.DUMMY.TOKEN.XXXX');
    expect(client.getState()).toMatchObject({ status: 'ready', botCheck: null });
    expect(api.requestsTo('POST', '/v1/sessions').at(-1)?.body?.turnstileToken).toBe(
      'XXXX.DUMMY.TOKEN.XXXX',
    );
  });
});

describe('two chats on one page (EC-R07)', () => {
  it('keeps their sessions and messages apart', async () => {
    const shopApi = new FakeChatApi();
    const clinicApi = new FakeChatApi();
    const shop = makeClient(shopApi);
    const clinic = makeClient(clinicApi, { publishableKey: `pk_${'c'.repeat(32)}` });
    await Promise.all([shop.start(), clinic.start()]);
    await until(shop, (s) => s.connection === 'live');
    shopApi.reply('shop only');
    await until(shop, (s) => s.messages.length === 1);
    expect(clinic.getState().messages).toEqual([]);
  });
});

describe('the event-stream parser', () => {
  it('handles events split anywhere, comments, several data lines and CRLF', () => {
    const events: SseEvent[] = [];
    const push = createSseParser((e) => events.push(e));
    const stream =
      ': hello\r\nid: 1-0\r\nevent: message\r\ndata: {"a":\r\ndata: 1}\r\n\r\nretry: 3000\n\nevent: typing\ndata: {}\n\n';
    for (let i = 0; i < stream.length; i += 3) push(stream.slice(i, i + 3));
    expect(events).toEqual([
      { id: '1-0', event: 'message', data: '{"a":\n1}' },
      { id: undefined, event: 'typing', data: '{}' },
    ]);
  });
});
