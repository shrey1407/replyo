import { createLogger } from '@replyo/observability';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockChannelsApp, FakeTelegram } from '../src/app.js';

const fake = new FakeTelegram();
const app = createMockChannelsApp(createLogger({ service: 'mock-test', level: 'silent' }), fake);
// Built at runtime so secret scanners never see a token-shaped literal in the repo.
const botId = 424242424;
const api = (method: string) => `/telegram/bot${botId}:${'AA'}${'m'.repeat(33)}/${method}`;

const textUpdate = (text: string) => ({
  message: {
    message_id: 1,
    date: 1_700_000_000,
    chat: { id: 555, type: 'private' },
    from: { id: 555, is_bot: false, first_name: 'Asha' },
    text,
  },
});

/** A Bot API reply, typed for the assertions below. */
interface ApiReply {
  ok: boolean;
  result?: unknown;
  description?: string;
}
const reply = (res: { body: unknown }) => res.body as ApiReply;

beforeEach(() => fake.reset());

describe('fake Telegram Bot API', () => {
  it('answers getMe for a well-formed token and 401s a malformed one, like Telegram', async () => {
    const me = await request(app).post(api('getMe'));
    expect(me.body).toMatchObject({ ok: true, result: { id: botId, is_bot: true } });
    const bad = await request(app).post('/telegram/botnot-a-token/getMe');
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual({ ok: false, error_code: 401, description: 'Unauthorized' });
  });

  it('delivers injected updates through getUpdates, and drops them once acknowledged', async () => {
    fake.injectUpdate(botId, textUpdate('hi'));
    const first = await request(app).post(api('getUpdates')).send({ timeout: 0 });
    const updates = reply(first).result as { update_id: number }[];
    expect(updates).toHaveLength(1);
    const updateId = updates[0]!.update_id;

    const acked = await request(app)
      .post(api('getUpdates'))
      .send({ offset: updateId + 1, timeout: 0 });
    expect(reply(acked).result).toEqual([]);
  });

  it('can deliver copies of one update in a single batch, like a retry after a crash', async () => {
    await request(app)
      .post(`/_control/telegram/${botId}/updates?copies=3`)
      .send(textUpdate('only once please'));
    const res = await request(app).post(api('getUpdates')).send({ timeout: 0 });
    const ids = (reply(res).result as { update_id: number }[]).map((u) => u.update_id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
  });

  it('never reuses IDs after a restart, as Telegram never does (Replyo dedupes on them)', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 24, 12) });
    try {
      const before = new FakeTelegram().injectUpdate(botId, textUpdate('before'));
      vi.setSystemTime(Date.now() + 5_000); // the fake restarts a few seconds later
      const after = new FakeTelegram().injectUpdate(botId, textUpdate('after'));
      expect(after.update_id).toBeGreaterThan(before.update_id);
      expect(after.update_id).toBeLessThan(2 ** 31); // 32-bit, like Telegram's
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes a long poll as soon as an update arrives', async () => {
    const started = Date.now();
    const poll = request(app).post(api('getUpdates')).send({ timeout: 10 });
    setTimeout(() => fake.injectUpdate(botId, textUpdate('hello')), 100);
    const res = await poll;
    expect(reply(res).result).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('refuses getUpdates while a webhook is set (409), like Telegram', async () => {
    await request(app)
      .post(api('setWebhook'))
      .send({ url: 'http://127.0.0.1:1/x', secret_token: 's' });
    const res = await request(app).post(api('getUpdates')).send({ timeout: 0 });
    expect(res.status).toBe(409);
  });

  it('records sent messages and rejects broken HTML with "can\'t parse entities"', async () => {
    const sent = await request(app)
      .post(api('sendMessage'))
      .send({ chat_id: '555', text: '<b>Hi</b> &amp; welcome', parse_mode: 'HTML' });
    expect(reply(sent).ok).toBe(true);
    expect(Number.isInteger((reply(sent).result as { message_id: number }).message_id)).toBe(true);
    expect(fake.calls(botId, 'sendMessage')).toHaveLength(1);

    const broken = await request(app)
      .post(api('sendMessage'))
      .send({ chat_id: '555', text: 'price < 500', parse_mode: 'HTML' });
    expect(broken.status).toBe(400);
    expect(reply(broken).description).toMatch(/can't parse entities/);
  });

  it('injects failures such as flood control with retry_after', async () => {
    await request(app).post(`/_control/telegram/${botId}/failures`).send({
      method: 'sendMessage',
      error_code: 429,
      description: 'Too Many Requests: retry after 3',
      retry_after: 3,
    });
    const limited = await request(app).post(api('sendMessage')).send({ chat_id: '555', text: 'x' });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ parameters: { retry_after: 3 } });
    const next = await request(app).post(api('sendMessage')).send({ chat_id: '555', text: 'x' });
    expect(next.status).toBe(200);
  });
});
