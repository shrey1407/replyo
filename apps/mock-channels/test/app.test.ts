import { createLogger } from '@replyo/observability';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createMockChannelsApp } from '../src/app.js';

const app = createMockChannelsApp(createLogger({ service: 'mock-test', level: 'silent' }));
// Built at runtime so secret scanners never see a token-shaped literal in the repo.
const fakeToken = `424242424:${'AA'}${'m'.repeat(33)}`;

describe('fake Telegram Bot API', () => {
  it('answers getMe for a well-formed token, like Telegram does', async () => {
    const res = await request(app).post(`/telegram/bot${fakeToken}/getMe`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, result: { id: 424242424, is_bot: true } });
  });

  it('rejects a malformed token with Telegram’s 401 shape', async () => {
    const res = await request(app).post('/telegram/botnot-a-token/getMe');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, error_code: 401, description: 'Unauthorized' });
  });

  it('says clearly which methods are not faked yet', async () => {
    const res = await request(app).post(`/telegram/bot${fakeToken}/sendMessage`);
    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({ ok: false });
  });

  it('serves a health endpoint', async () => {
    expect((await request(app).get('/healthz')).status).toBe(200);
  });
});
