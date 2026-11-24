import { describe, expect, it } from 'vitest';
import { CONTENT_HIDDEN, maskDeep, maskString, REDACTED } from '../src/index.js';

// Built at runtime so secret scanners never see a token-shaped literal in the repo.
const secretPart = `AA${'x'.repeat(33)}`;
const telegramToken = `123456789:${secretPart}`;

describe('maskString', () => {
  it.each([
    ['+91 98765 43210', '+91******3210'],
    ['+919876543210', '+91******3210'],
    ['call 9876543210 now', 'call ******3210 now'],
    ['card 4111 1111 1111 1111', 'card ******1111'],
    ['aadhaar 1234-5678-9012', 'aadhaar ******9012'],
    ['PAN ABCDE1234F', 'PAN [pan]'],
    ['priya.sharma@example.com wrote', 'p***@example.com wrote'],
    ['Authorization: Bearer abc.def-123', 'Authorization: Bearer [redacted]'],
    [
      'postgres://replyo_app:s3cret@db:5432/replyo',
      'postgres://replyo_app:[redacted]@db:5432/replyo',
    ],
    ['redis://:s3cret@cache:6379/0', 'redis://:[redacted]@cache:6379/0'],
    ['POST /webhooks/telegram/Zx9_kq-LmN0pQrStUvWxYz', 'POST /webhooks/telegram/[key]'],
  ])('masks %s', (input, expected) => {
    expect(maskString(input)).toBe(expected);
  });

  it('removes Telegram bot tokens, including inside Bot API URLs', () => {
    const masked = maskString(`GET https://api.telegram.org/bot${telegramToken}/getMe failed`);
    expect(masked).not.toContain(secretPart);
    expect(masked).toContain('[telegram-token]');
  });

  it('removes API keys, Meta tokens and JWTs', () => {
    const openAiKey = `sk-${'a1'.repeat(20)}`;
    const metaToken = `EAA${'Bc'.repeat(30)}`;
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'c2lnbmF0dXJlLXZhbHVl'].join('.');
    const masked = maskString(`${openAiKey} ${metaToken} ${jwt}`);
    expect(masked).toBe('[api-key] [meta-token] [jwt]');
  });

  it('leaves our own IDs and ordinary text alone', () => {
    const text =
      'tenant 0193a8b0-0000-7000-8000-000000000001 conversation 01937c6e-1a2b-7c3d-8e4f-123456789012 ' +
      'order 1042 total ₹1,299.00 at 2026-11-24T10:20:30.123Z took 845 ms';
    expect(maskString(text)).toBe(text);
  });
});

describe('maskDeep', () => {
  it('drops values under secret-looking keys, whatever their shape', () => {
    expect(
      maskDeep({
        botToken: telegramToken,
        password: 'pw',
        Authorization: 'Basic x',
        'x-telegram-bot-api-secret-token': 'abc',
        databaseUrl: 'postgres://u:p@h/db',
        token_ciphertext: Buffer.from('xyz'),
        nested: { apiKey: 'k' },
      }),
    ).toEqual({
      botToken: REDACTED,
      password: REDACTED,
      Authorization: REDACTED,
      'x-telegram-bot-api-secret-token': REDACTED,
      databaseUrl: REDACTED,
      token_ciphertext: REDACTED,
      nested: { apiKey: REDACTED },
    });
  });

  it('hides message content (D-023: logs carry IDs, never conversations)', () => {
    expect(maskDeep({ text: 'mera order kab aayega?', caption: 'photo', body: { a: 1 } })).toEqual({
      text: CONTENT_HIDDEN,
      caption: CONTENT_HIDDEN,
      body: CONTENT_HIDDEN,
    });
  });

  it('masks phone numbers stored as numbers under personal keys', () => {
    expect(maskDeep({ wa_id: 919876543210, phone: '+91 98765 43210' })).toEqual({
      wa_id: '+91******3210',
      phone: '+91******3210',
    });
  });

  it('masks errors, including their stack and cause chain', () => {
    const cause = new Error(`fetch https://api.telegram.org/bot${telegramToken}/sendMessage`);
    const err = new Error('send failed for +91 98765 43210', { cause });
    const masked = JSON.stringify(maskDeep({ err }));
    expect(masked).not.toContain(secretPart);
    expect(masked).not.toContain('98765');
    expect(masked).toContain('"type":"Error"');
  });

  it('survives cycles, buffers, maps and deep nesting', () => {
    const cyclic: Record<string, unknown> = { name: 'a' };
    cyclic.self = cyclic;
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 20; i += 1) {
      deep.next = {};
      deep = deep.next as Record<string, unknown>;
    }
    expect(maskDeep(cyclic)).toEqual({ name: 'a', self: '[circular]' });
    expect(maskDeep({ file: Buffer.alloc(3) })).toEqual({ file: '[binary 3 bytes]' });
    expect(maskDeep(new Map([['phone', '9876543210']]))).toEqual({ phone: '******3210' });
    expect(JSON.stringify(maskDeep(root))).toContain('[too deep]');
  });
});
