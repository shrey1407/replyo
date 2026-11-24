/**
 * The adapter contract (ARCHITECTURE §18.1): every channel must pass the same cases, so the
 * shared core can rely on them, and a future channel can't quietly skip a rule.
 */
import { describe, expect, it } from 'vitest';
import { telegram, web, whatsapp, type InboundEvent, type SendErrorClass } from '../src/index.js';

interface AdapterUnderTest {
  name: string;
  /** A customer's text message, as the app would deliver it. */
  textPayload(text: string, customer: string, messageId: string): unknown;
  /** The contact ID the channel gives that customer (the web prefixes it: contract 1, TRACKS.md). */
  senderId?(customer: string): string;
  parse(payload: unknown): InboundEvent[];
  classify(err: unknown): SendErrorClass;
  errors: {
    outage: unknown;
    network: unknown;
    rateLimited: unknown;
    badCredentials: unknown;
    ourBug: unknown;
  };
  maxTextLength: number;
}

const adapters: AdapterUnderTest[] = [
  {
    name: 'telegram',
    textPayload: (text, customer, messageId) => ({
      update_id: Number(messageId),
      message: {
        message_id: Number(messageId),
        date: 1_764_000_000,
        chat: { id: Number(customer), type: 'private' },
        from: { id: Number(customer), is_bot: false, first_name: 'Asha' },
        text,
      },
    }),
    parse: (payload) => telegram.parseTelegramUpdate(payload),
    classify: telegram.classifyTelegramError,
    errors: {
      outage: new telegram.TelegramApiError('sendMessage', 502, 'Bad Gateway'),
      network: new telegram.TelegramNetworkError('sendMessage', 'timeout'),
      rateLimited: new telegram.TelegramApiError(
        'sendMessage',
        429,
        'Too Many Requests: retry after 5',
        5,
      ),
      badCredentials: new telegram.TelegramApiError('sendMessage', 401, 'Unauthorized'),
      ourBug: new telegram.TelegramApiError(
        'sendMessage',
        400,
        'Bad Request: message text is empty',
      ),
    },
    maxTextLength: telegram.TELEGRAM_LIMITS.maxTextLength,
  },
  {
    name: 'whatsapp',
    textPayload: (text, customer, messageId) => ({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '812345678',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550001111', phone_number_id: '700000000001' },
                contacts: [{ profile: { name: 'Asha' }, wa_id: customer }],
                messages: [
                  {
                    from: customer,
                    id: `wamid.${messageId}`,
                    timestamp: '1764000000',
                    type: 'text',
                    text: { body: text },
                  },
                ],
              },
            },
          ],
        },
      ],
    }),
    parse: (payload) =>
      whatsapp.parseWhatsAppWebhook(payload).map((item) => item.event as InboundEvent),
    classify: whatsapp.classifyWhatsAppError,
    errors: {
      outage: new whatsapp.WhatsAppApiError(
        'sendText',
        500,
        131000,
        undefined,
        'Something went wrong',
      ),
      network: new whatsapp.WhatsAppNetworkError('sendText', 'timeout'),
      rateLimited: new whatsapp.WhatsAppApiError(
        'sendText',
        400,
        130429,
        undefined,
        'Rate limit hit',
      ),
      badCredentials: new whatsapp.WhatsAppApiError(
        'sendText',
        401,
        190,
        undefined,
        'Invalid OAuth access token',
      ),
      ourBug: new whatsapp.WhatsAppApiError('sendText', 400, 100, undefined, 'Invalid parameter'),
    },
    maxTextLength: whatsapp.WHATSAPP_LIMITS.maxTextLength,
  },
  {
    name: 'web',
    // What the chat API saves after checking the session (ARCHITECTURE §18.10).
    textPayload: (text, customer, messageId) => ({
      v: 1,
      type: 'message',
      clientMessageId: `msg-${messageId.padStart(6, '0')}`,
      sender: { externalId: `user:${customer}`, displayName: 'Asha' },
      text,
      sentAt: '2026-11-24T10:00:00.000Z',
    }),
    senderId: (customer) => `user:${customer}`,
    parse: (payload) => web.parseWebEvent(payload),
    classify: web.classifyWebError,
    errors: {
      outage: new web.WebDeliveryError('unavailable'),
      network: new web.WebDeliveryError('timeout'),
      rateLimited: new web.WebDeliveryError('rate_limited', 5),
      badCredentials: new web.WebDeliveryError('channel_off'),
      ourBug: new web.WebDeliveryError('invalid'),
    },
    maxTextLength: web.WEB_LIMITS.maxTextLength,
  },
];

describe.each(adapters)('the $name adapter', (adapter) => {
  it("turns a customer's text into one private message, with who sent it and a stable ID", () => {
    const payload = adapter.textPayload('mera order kab aayega?', '919812345678', '4242');
    const [event] = adapter.parse(payload);
    expect(event).toMatchObject({
      type: 'message',
      kind: 'text',
      text: 'mera order kab aayega?',
      chat: { kind: 'private' },
      sender: {
        externalId: adapter.senderId?.('919812345678') ?? '919812345678',
        displayName: 'Asha',
      },
    });
    // The same delivery always means the same message: the core dedupes on this (D-005).
    expect(adapter.parse(structuredClone(payload))).toEqual(adapter.parse(payload));
    expect(event?.type === 'message' && event.providerMessageId).toBeTruthy();
  });

  it("never throws on garbage: it ignores what it can't read", () => {
    for (const garbage of [null, 42, 'text', [], {}, { message: 'nope' }, { entry: [{}] }]) {
      expect(() => adapter.parse(garbage)).not.toThrow();
      expect(adapter.parse(garbage).every((e) => e.type === 'ignored')).toBe(true);
    }
  });

  it('classifies failures the same way: outages retry, limits wait, bad credentials pause, bugs give up', () => {
    expect(adapter.classify(adapter.errors.outage).action).toBe('retry');
    expect(adapter.classify(adapter.errors.network).action).toBe('retry');
    const limited = adapter.classify(adapter.errors.rateLimited);
    expect(limited.action).toBe('retry_after');
    expect(limited.action === 'retry_after' && limited.seconds).toBeGreaterThan(0);
    expect(adapter.classify(adapter.errors.badCredentials).action).toBe('pause_channel');
    expect(adapter.classify(adapter.errors.ourBug).action).toBe('give_up');
    expect(adapter.classify(new Error('something unexpected')).action).not.toBe('pause_channel');
  });

  it('allows 4,096 characters per message', () => {
    expect(adapter.maxTextLength).toBe(4096);
  });
});
