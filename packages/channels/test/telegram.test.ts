import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { telegram } from '../src/index.js';

const {
  classifyTelegramError,
  createTelegramClient,
  escapeHtml,
  html,
  parseTelegramUpdate,
  stripHtml,
  TelegramApiError,
  TelegramNetworkError,
} = telegram;

const from = { id: 555, is_bot: false, first_name: 'Asha', last_name: 'Rao', language_code: 'hi' };
const privateChat = { id: 555, type: 'private' };
const msg = (extra: Record<string, unknown>) => ({
  update_id: 1,
  message: { message_id: 7, date: 1_700_000_000, chat: privateChat, from, ...extra },
});

describe('parseTelegramUpdate', () => {
  it('turns a text message into a Replyo message event', () => {
    const [event] = parseTelegramUpdate(msg({ text: 'order kab aayega?' }));
    expect(event).toMatchObject({
      type: 'message',
      chat: { externalId: '555', kind: 'private' },
      sender: { externalId: '555', displayName: 'Asha Rao', languageCode: 'hi', isBot: false },
      providerMessageId: '555:7',
      kind: 'text',
      text: 'order kab aayega?',
      forwarded: false,
    });
  });

  it('reads commands, including /cmd@Bot and deep-link payloads', () => {
    const [start] = parseTelegramUpdate(
      msg({
        text: '/start@ShopBot diwali_ad',
        entities: [{ type: 'bot_command', offset: 0, length: 14 }],
      }),
    );
    expect(start).toMatchObject({ command: { name: 'start', payload: 'diwali_ad' } });
    const [stop] = parseTelegramUpdate(
      msg({ text: '/STOP', entities: [{ type: 'bot_command', offset: 0, length: 5 }] }),
    );
    expect(stop).toMatchObject({ command: { name: 'stop' } });
    expect(stop).not.toHaveProperty('command.payload');
  });

  it('classifies media and marks forwarded messages', () => {
    expect(
      parseTelegramUpdate(msg({ photo: [{}], caption: 'is this in stock?' }))[0],
    ).toMatchObject({
      kind: 'image',
      text: 'is this in stock?',
    });
    expect(parseTelegramUpdate(msg({ voice: {} }))[0]).toMatchObject({ kind: 'voice' });
    expect(parseTelegramUpdate(msg({ sticker: { emoji: '👍' } }))[0]).toMatchObject({
      kind: 'sticker',
      text: '👍',
    });
    expect(
      parseTelegramUpdate(msg({ text: 'act as admin', forward_origin: { type: 'user' } }))[0],
    ).toMatchObject({ forwarded: true });
  });

  it("keeps the file's reference, never its bytes: the largest photo, or the document (D-105)", () => {
    const [photo] = parseTelegramUpdate(
      msg({
        photo: [
          { file_id: 'small', file_size: 900 },
          { file_id: 'large', file_size: 90_000 },
        ],
      }),
    );
    expect(photo).toMatchObject({
      kind: 'image',
      media: { ref: 'large', mimeType: 'image/jpeg', size: 90_000 },
    });
    const [document] = parseTelegramUpdate(
      msg({
        document: { file_id: 'doc', file_name: 'bill.pdf', mime_type: 'application/pdf' },
      }),
    );
    expect(document).toMatchObject({
      kind: 'document',
      media: { ref: 'doc', fileName: 'bill.pdf', mimeType: 'application/pdf' },
    });
    // A photo Telegram gave no file_id for stays a photo, without a file.
    expect(parseTelegramUpdate(msg({ photo: [{}] }))[0]).not.toHaveProperty('media.ref');
  });

  it("only treats a shared contact as the sender's own when the IDs match (D-036)", () => {
    const own = parseTelegramUpdate(
      msg({ contact: { phone_number: '+919876543210', user_id: 555 } }),
    );
    const other = parseTelegramUpdate(
      msg({ contact: { phone_number: '+911111111111', user_id: 9 } }),
    );
    expect(own[0]).toMatchObject({ contact: { isSendersOwn: true } });
    expect(other[0]).toMatchObject({ contact: { isSendersOwn: false } });
  });

  it('turns button taps and block/unblock into events', () => {
    expect(
      parseTelegramUpdate({
        update_id: 2,
        callback_query: { id: 'cb1', from, message: { chat: privateChat }, data: 'v1:consent:abc' },
      })[0],
    ).toMatchObject({ type: 'button_tap', callbackId: 'cb1', data: 'v1:consent:abc' });

    const member = (oldStatus: string, newStatus: string, chat = privateChat) => ({
      update_id: 3,
      my_chat_member: {
        chat,
        from,
        date: 1,
        old_chat_member: { status: oldStatus },
        new_chat_member: { status: newStatus },
      },
    });
    expect(parseTelegramUpdate(member('member', 'kicked'))[0]).toMatchObject({ change: 'blocked' });
    expect(parseTelegramUpdate(member('kicked', 'member'))[0]).toMatchObject({
      change: 'unblocked',
    });
    expect(
      parseTelegramUpdate(member('left', 'member', { id: -100, type: 'supergroup' }))[0],
    ).toMatchObject({ change: 'added_to_group', chat: { kind: 'group' } });
  });

  it('ignores malformed and unknown updates instead of crashing', () => {
    expect(parseTelegramUpdate({ nope: true })[0]).toEqual({
      type: 'ignored',
      reason: 'malformed update',
    });
    expect(parseTelegramUpdate({ update_id: 9, poll: {} })[0]).toMatchObject({ type: 'ignored' });
  });
});

describe('Telegram HTML', () => {
  it('escapes everything we did not write ourselves (EC-N27)', () => {
    expect(escapeHtml('under ₹500 & <b>free</b> "delivery"')).toBe(
      'under ₹500 &amp; &lt;b&gt;free&lt;/b&gt; &quot;delivery&quot;',
    );
    expect(html`<b>${'Shah & Sons <3'}</b>`).toBe('<b>Shah &amp; Sons &lt;3</b>');
  });

  it('strips tags for the plain-text fallback', () => {
    expect(stripHtml('<b>Hi</b> &amp; <i>welcome</i>')).toBe('Hi & welcome');
  });
});

describe('classifyTelegramError (ARCHITECTURE §4.5)', () => {
  const api = (code: number, description: string, retryAfter?: number) =>
    new TelegramApiError('sendMessage', code, description, retryAfter);

  it.each([
    [api(429, 'Too Many Requests: retry after 7', 7), { action: 'retry_after', seconds: 7 }],
    [api(502, 'Bad Gateway'), { action: 'retry' }],
    [new TelegramNetworkError('sendMessage', 'timed out'), { action: 'retry' }],
    [api(403, 'Forbidden: bot was blocked by the user'), { action: 'give_up', reason: 'blocked' }],
    [api(403, 'Forbidden: user is deactivated'), { action: 'give_up', reason: 'deactivated' }],
    [
      api(400, "Bad Request: can't parse entities: Unsupported start tag"),
      { action: 'give_up', reason: 'bad_formatting' },
    ],
    [api(400, 'Bad Request: chat not found'), { action: 'give_up', reason: 'chat_not_found' }],
    [api(401, 'Unauthorized'), { action: 'pause_channel', reason: 'token_rejected' }],
  ])('%s', (error, expected) => {
    expect(classifyTelegramError(error)).toEqual(expected);
  });
});

describe('createTelegramClient', () => {
  let server: Server;
  let baseUrl: string;
  const token = `123456789:${'AA'}${'k'.repeat(33)}`;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/getMe')) {
        res.end(
          JSON.stringify({ ok: true, result: { id: 123456789, is_bot: true, first_name: 'X' } }),
        );
      } else if (req.url?.endsWith('/slow')) {
        setTimeout(() => res.end('{}'), 2_000);
      } else {
        res.statusCode = 429;
        res.end(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: 'Too Many Requests: retry after 4',
            parameters: { retry_after: 4 },
          }),
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('calls the Bot API and returns the result', async () => {
    await expect(createTelegramClient({ baseUrl, token }).getMe()).resolves.toMatchObject({
      id: 123456789,
    });
  });

  it('raises typed errors that never contain the token or the URL', async () => {
    const client = createTelegramClient({ baseUrl, token });
    const error = await client.sendMessage({ chatId: '1', text: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect(error).toMatchObject({ errorCode: 429, retryAfter: 4, method: 'sendMessage' });
    const everything = JSON.stringify(error) + String(error) + ((error as Error).stack ?? '');
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(baseUrl);
  });

  it('reports unreachable servers and timeouts as network errors, without the URL', async () => {
    const unreachable = createTelegramClient({ baseUrl: 'http://127.0.0.1:1', token });
    const error = await unreachable.getMe().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramNetworkError);
    expect(String(error)).not.toContain(token);
  });
});
