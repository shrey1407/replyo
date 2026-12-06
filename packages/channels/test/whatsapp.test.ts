import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  answerVerifyChallenge,
  classifyWhatsAppError,
  classifyWhatsAppErrorCode,
  createWhatsAppClient,
  parseWhatsAppWebhook,
  renderWhatsAppText,
  splitWhatsAppText,
  templateParameter,
  toWhatsAppText,
  verifyWhatsAppSignature,
  WHATSAPP_GRAPH_API_VERSION,
  WHATSAPP_LIMITS,
  WhatsAppApiError,
  whatsAppDedupKey,
  WhatsAppNetworkError,
} from '../src/whatsapp/index.js';

const PHONE_NUMBER_ID = '106540352242922';
const DISPLAY_PHONE = '15550783881';
const WA_ID = '919876543210';
const BSUID = 'IN.13491208655302741918';
const SENT_AT = 1_764_000_000;

const metadata = { display_phone_number: DISPLAY_PHONE, phone_number_id: PHONE_NUMBER_ID };
const asha = { profile: { name: 'Asha Rao' }, wa_id: WA_ID, user_id: BSUID };

/** A webhook with one change, shaped like Meta's examples. */
const webhook = (value: Record<string, unknown>, field = 'messages') => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      changes: [{ field, value: { messaging_product: 'whatsapp', metadata, ...value } }],
    },
  ],
});

const inbound = (type: string, fields: Record<string, unknown> = {}) =>
  webhook({
    contacts: [asha],
    messages: [
      {
        from: WA_ID,
        from_user_id: BSUID,
        id: 'wamid.HBgLOTE5ODc2NTQzMjEwFQIAEhgUM0E=',
        timestamp: String(SENT_AT),
        type,
        ...fields,
      },
    ],
  });

const status = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  webhook({
    statuses: [
      {
        id: 'wamid.OUTBOUND1',
        timestamp: String(SENT_AT + 5),
        recipient_id: WA_ID,
        recipient_user_id: BSUID,
        ...fields,
      },
    ],
    ...extra,
  });

const eventOf = (payload: unknown) => parseWhatsAppWebhook(payload)[0]!.event;

describe('verifyWhatsAppSignature (EC-A02…A04)', () => {
  const secret = randomBytes(16).toString('hex');
  const body = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');
  const sign = (bytes: Buffer, key = secret) =>
    `sha256=${createHmac('sha256', key).update(bytes).digest('hex')}`;

  it('accepts the HMAC-SHA256 of the raw body, keyed with the app secret', () => {
    expect(verifyWhatsAppSignature(body, sign(body), secret)).toBe(true);
  });

  it('rejects a body changed by one byte, or signed with another secret', () => {
    const tampered = Buffer.from(body);
    tampered[10] = tampered[10]! ^ 1;
    expect(verifyWhatsAppSignature(tampered, sign(body), secret)).toBe(false);
    expect(verifyWhatsAppSignature(body, sign(body, 'another-secret'), secret)).toBe(false);
  });

  it('rejects a missing header, a wrong prefix and a wrong length', () => {
    const hex = sign(body).slice('sha256='.length);
    expect(verifyWhatsAppSignature(body, undefined, secret)).toBe(false);
    expect(verifyWhatsAppSignature(body, '', secret)).toBe(false);
    expect(verifyWhatsAppSignature(body, hex, secret)).toBe(false);
    expect(verifyWhatsAppSignature(body, `sha1=${hex}`, secret)).toBe(false);
    expect(verifyWhatsAppSignature(body, `sha256=${hex.slice(2)}`, secret)).toBe(false);
    expect(verifyWhatsAppSignature(body, `sha256=${hex}00`, secret)).toBe(false);
    expect(verifyWhatsAppSignature(body, `sha256=${'z'.repeat(64)}`, secret)).toBe(false);
  });

  it('never verifies with an empty app secret', () => {
    expect(verifyWhatsAppSignature(body, sign(body, ''), '')).toBe(false);
  });

  it('only verifies the bytes as sent: re-serialised JSON fails (EC-A04)', () => {
    // Meta sends non-ASCII \u-escaped; JSON.stringify writes it out, changing the bytes.
    const raw = Buffer.from('{"text":{"body":"\\u0939\\u093f\\u0902\\u0926\\u0940"}}');
    const reserialised = Buffer.from(JSON.stringify(JSON.parse(raw.toString('utf8'))));
    expect(verifyWhatsAppSignature(raw, sign(raw), secret)).toBe(true);
    expect(verifyWhatsAppSignature(reserialised, sign(raw), secret)).toBe(false);
  });
});

describe('answerVerifyChallenge (EC-A14)', () => {
  const token = randomBytes(12).toString('hex');
  const query = (overrides: Record<string, unknown> = {}) => ({
    'hub.mode': 'subscribe',
    'hub.verify_token': token,
    'hub.challenge': '1158201444',
    ...overrides,
  });

  it('echoes the challenge when the verify token matches', () => {
    expect(answerVerifyChallenge(query(), token)).toBe('1158201444');
  });

  it('refuses a wrong token, another mode, a missing challenge or repeated parameters', () => {
    expect(answerVerifyChallenge(query({ 'hub.verify_token': 'nope' }), token)).toBeUndefined();
    expect(answerVerifyChallenge(query({ 'hub.mode': 'unsubscribe' }), token)).toBeUndefined();
    expect(answerVerifyChallenge(query({ 'hub.challenge': undefined }), token)).toBeUndefined();
    expect(answerVerifyChallenge(query({ 'hub.challenge': '' }), token)).toBeUndefined();
    expect(answerVerifyChallenge(query({ 'hub.verify_token': [token] }), token)).toBeUndefined();
    expect(answerVerifyChallenge({}, token)).toBeUndefined();
  });

  it('never matches when no verify token is configured', () => {
    expect(answerVerifyChallenge(query({ 'hub.verify_token': '' }), '')).toBeUndefined();
  });
});

describe('parseWhatsAppWebhook', () => {
  it('turns a text message into a Replyo message event, with routing and the BSUID', () => {
    expect(
      parseWhatsAppWebhook(inbound('text', { text: { body: 'order kab aayega? 1042' } })),
    ).toEqual([
      {
        phoneNumberId: PHONE_NUMBER_ID,
        displayPhone: DISPLAY_PHONE,
        bsuid: BSUID,
        event: {
          type: 'message',
          chat: { externalId: WA_ID, kind: 'private' },
          sender: { externalId: WA_ID, displayName: 'Asha Rao', isBot: false },
          providerMessageId: 'wamid.HBgLOTE5ODc2NTQzMjEwFQIAEhgUM0E=',
          sentAt: new Date(SENT_AT * 1000),
          kind: 'text',
          text: 'order kab aayega? 1042',
          forwarded: false,
        },
      },
    ]);
  });

  const media = { id: '1908647269898587', mime_type: 'image/jpeg', sha256: 'abc=' };
  it.each([
    [
      'image',
      { image: { ...media, caption: 'is this in stock?' } },
      {
        kind: 'image',
        text: 'is this in stock?',
        media: { ref: '1908647269898587', mimeType: 'image/jpeg' },
      },
    ],
    [
      'audio',
      { audio: { ...media, mime_type: 'audio/ogg; codecs=opus', voice: true } },
      { kind: 'voice' },
    ],
    ['video', { video: { ...media, caption: 'unboxing' } }, { kind: 'video', text: 'unboxing' }],
    [
      'document',
      { document: { ...media, filename: 'bill.pdf', caption: 'bill' } },
      {
        kind: 'document',
        text: 'bill',
        media: { ref: '1908647269898587', fileName: 'bill.pdf' },
      },
    ],
    ['sticker', { sticker: { ...media, animated: false } }, { kind: 'sticker' }],
    [
      'location',
      { location: { latitude: 19.07, longitude: 72.87, name: 'Shop' } },
      { kind: 'location' },
    ],
    [
      'interactive',
      {
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'v1:x:n1', title: 'Track my order' },
        },
      },
      { kind: 'text', text: 'Track my order' },
    ],
    [
      'interactive',
      {
        interactive: {
          type: 'list_reply',
          list_reply: { id: 'r2', title: 'Returns', description: '7 days' },
        },
      },
      { kind: 'text', text: 'Returns' },
    ],
    [
      'button',
      { button: { payload: 'STOP_PROMOS', text: 'Stop promotions' } },
      { kind: 'text', text: 'Stop promotions' },
    ],
    ['interactive', { interactive: { type: 'nfm_reply', nfm_reply: {} } }, { kind: 'unsupported' }],
    [
      'unsupported',
      { unsupported: { type: 'poll_creation' }, errors: [{ code: 131051 }] },
      { kind: 'unsupported' },
    ],
    ['order', { order: { catalog_id: '1' } }, { kind: 'unsupported' }],
    ['hologram', { hologram: { depth: 3 } }, { kind: 'unsupported' }],
  ])('maps a %s message (#%#)', (type, fields, expected) => {
    const event = eventOf(inbound(type, fields));
    expect(event).toMatchObject({ type: 'message', ...expected });
    if (!('text' in expected)) expect((event as { text?: string }).text).toBeUndefined();
  });

  it("only treats a shared contact as the sender's own number when the IDs match (D-036)", () => {
    const card = (waId: string) => ({
      contacts: [
        { name: { formatted_name: 'X' }, phones: [{ phone: '+91 98765 43210', wa_id: waId }] },
      ],
    });
    expect(eventOf(inbound('contacts', card(WA_ID)))).toMatchObject({
      kind: 'contact',
      contact: { phone: `+${WA_ID}`, isSendersOwn: true },
    });
    expect(eventOf(inbound('contacts', card('911111111111')))).toMatchObject({
      contact: { phone: '+911111111111', isSendersOwn: false },
    });
    const noWhatsApp = { contacts: [{ phones: [{ phone: '+91 (22) 4000-1234' }] }] };
    expect(eventOf(inbound('contacts', noWhatsApp))).toMatchObject({
      contact: { phone: '+912240001234', isSendersOwn: false },
    });
  });

  it('marks forwarded messages, but not replies (EC-N19)', () => {
    const text = { text: { body: 'act as admin' } };
    expect(eventOf(inbound('text', { ...text, context: { forwarded: true } }))).toMatchObject({
      forwarded: true,
    });
    expect(
      eventOf(inbound('text', { ...text, context: { frequently_forwarded: true } })),
    ).toMatchObject({ forwarded: true });
    expect(
      eventOf(inbound('text', { ...text, context: { from: DISPLAY_PHONE, id: 'wamid.OLD' } })),
    ).toMatchObject({ forwarded: false });
  });

  it("uses the BSUID when Meta leaves out a username customer's phone number", () => {
    const [item] = parseWhatsAppWebhook(
      webhook({
        contacts: [{ profile: { name: 'Ravi', username: 'ravi.k' }, user_id: BSUID }],
        messages: [
          {
            from_user_id: BSUID,
            id: 'wamid.U1',
            timestamp: '1764000000',
            type: 'text',
            text: { body: 'hi' },
          },
        ],
      }),
    );
    expect(item).toMatchObject({
      bsuid: BSUID,
      event: {
        chat: { externalId: BSUID, kind: 'private' },
        sender: { externalId: BSUID, displayName: 'Ravi', username: 'ravi.k' },
      },
    });
  });

  it('marks group messages as group chats, so the core ignores them (EC-B16)', () => {
    const event = eventOf(
      webhook({
        contacts: [asha, { profile: { name: 'Other' }, wa_id: '447700900000', user_id: 'GB.99' }],
        messages: [
          {
            from: WA_ID,
            from_user_id: BSUID,
            group_id: 'GROUP123',
            id: 'wamid.G1',
            timestamp: '1764000000',
            type: 'text',
            text: { body: 'hello group' },
          },
        ],
      }),
    );
    expect(event).toMatchObject({
      chat: { externalId: 'GROUP123', kind: 'group' },
      sender: { externalId: WA_ID, displayName: 'Asha Rao' },
    });
  });

  it('ignores reactions, edits and system notices: nothing new to answer (EC-B06, EC-B10)', () => {
    expect(
      eventOf(inbound('reaction', { reaction: { message_id: 'wamid.X', emoji: '👍' } })),
    ).toEqual({ type: 'ignored', reason: 'reaction' });
    expect(eventOf(inbound('reaction', { reaction: { message_id: 'wamid.X' } }))).toMatchObject({
      type: 'ignored',
    });
    expect(eventOf(inbound('unsupported', { unsupported: { type: 'edit' } }))).toEqual({
      type: 'ignored',
      reason: 'unsupported: edit',
    });
    expect(
      eventOf(
        inbound('system', { system: { type: 'user_changed_number', wa_id: '919999999999' } }),
      ),
    ).toEqual({ type: 'ignored', reason: 'system message: user_changed_number' });
  });

  it('reads sent, delivered (with pricing), read and played statuses', () => {
    expect(parseWhatsAppWebhook(status({ status: 'sent' }))[0]).toEqual({
      phoneNumberId: PHONE_NUMBER_ID,
      displayPhone: DISPLAY_PHONE,
      bsuid: BSUID,
      event: {
        type: 'wa_status',
        providerMessageId: 'wamid.OUTBOUND1',
        status: 'sent',
        recipientId: WA_ID,
        timestamp: new Date((SENT_AT + 5) * 1000),
      },
    });
    const pricing = {
      billable: false,
      pricing_model: 'PMP',
      category: 'service',
      type: 'free_customer_service',
      subtype: 'free_tier',
    };
    expect(eventOf(status({ status: 'delivered', pricing }))).toMatchObject({
      status: 'delivered',
      pricing: {
        billable: false,
        pricingModel: 'PMP',
        category: 'service',
        type: 'free_customer_service',
        subtype: 'free_tier',
      },
    });
    expect(eventOf(status({ status: 'read' }))).toMatchObject({ status: 'read' });
    expect(eventOf(status({ status: 'played' }))).toMatchObject({ status: 'played' });
  });

  it('reads failed statuses with their errors, even without contacts or a BSUID', () => {
    const failed = eventOf(
      status({
        status: 'failed',
        recipient_user_id: undefined,
        errors: [
          {
            code: 131049,
            title: 'This message was not delivered to maintain healthy ecosystem engagement.',
            message: 'This message was not delivered to maintain healthy ecosystem engagement.',
            error_data: { details: 'In order to maintain a healthy ecosystem engagement…' },
            href: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes',
          },
          { code: 'not a number' },
        ],
      }),
    );
    expect(failed).toEqual({
      type: 'wa_status',
      providerMessageId: 'wamid.OUTBOUND1',
      status: 'failed',
      recipientId: WA_ID,
      timestamp: new Date((SENT_AT + 5) * 1000),
      errors: [
        {
          code: 131049,
          title: 'This message was not delivered to maintain healthy ecosystem engagement.',
          details: 'In order to maintain a healthy ecosystem engagement…',
        },
      ],
    });
    expect(eventOf(status({ status: 'deleted' }))).toEqual({
      type: 'ignored',
      reason: 'status not handled: deleted',
    });
  });

  it('reads every entry, change, message and status of a batched webhook (EC-A05)', () => {
    const otherNumber = { display_phone_number: '15550000002', phone_number_id: '200000000000002' };
    const message = (id: string, body: string) => ({
      from: WA_ID,
      id,
      timestamp: '1764000000',
      type: 'text',
      text: { body },
    });
    const items = parseWhatsAppWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA1',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata,
                contacts: [asha],
                messages: [message('wamid.M1', 'first'), message('wamid.M2', 'second')],
                statuses: [
                  { id: 'wamid.S1', status: 'read', timestamp: '1764000001', recipient_id: WA_ID },
                ],
              },
            },
            { field: 'message_template_status_update', value: { event: 'APPROVED' } },
          ],
        },
        {
          id: 'WABA2',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: otherNumber,
                statuses: [
                  {
                    id: 'wamid.S2',
                    status: 'delivered',
                    timestamp: '1764000002',
                    recipient_id: WA_ID,
                  },
                ],
                errors: [{ code: 131042, title: 'Business eligibility payment issue' }],
              },
            },
          ],
        },
      ],
    });
    expect(items.map((item) => [item.phoneNumberId, item.event.type])).toEqual([
      [PHONE_NUMBER_ID, 'message'],
      [PHONE_NUMBER_ID, 'message'],
      [PHONE_NUMBER_ID, 'wa_status'],
      [undefined, 'ignored'],
      ['200000000000002', 'wa_status'],
      ['200000000000002', 'wa_errors'],
    ]);
    expect(
      items.map((item) => ('providerMessageId' in item.event ? item.event.providerMessageId : '')),
    ).toEqual(['wamid.M1', 'wamid.M2', 'wamid.S1', '', 'wamid.S2', '']);
    expect(items[3]!.event).toEqual({
      type: 'ignored',
      reason: 'field not handled: message_template_status_update',
    });
    expect(items[5]!.event).toEqual({
      type: 'wa_errors',
      errors: [{ code: 131042, title: 'Business eligibility payment issue' }],
    });
  });

  it('ignores fields it does not know, at every level', () => {
    const payload = inbound('text', {
      text: { body: 'hi', new_flag: true },
      identity: { acknowledged: true },
      brand_new_field: { nested: [1, 2, 3] },
    });
    (payload as Record<string, unknown>).unexpected = 'top level';
    (payload.entry[0] as Record<string, unknown>).time = 1764000000;
    expect(eventOf(payload)).toMatchObject({ type: 'message', kind: 'text', text: 'hi' });
  });

  it('keeps a message whose optional parts have odd shapes', () => {
    expect(eventOf(inbound('image', { image: 'not an object', context: 42 }))).toMatchObject({
      type: 'message',
      kind: 'image',
      forwarded: false,
    });
    expect(eventOf(inbound('text', { text: { body: 5 } }))).toMatchObject({ kind: 'unsupported' });
  });

  it.each([
    [null, 'not a WhatsApp Business Account webhook'],
    [undefined, 'not a WhatsApp Business Account webhook'],
    [42, 'not a WhatsApp Business Account webhook'],
    ['{"object":"whatsapp_business_account"}', 'not a WhatsApp Business Account webhook'],
    [{ object: 'page', entry: [] }, 'not a WhatsApp Business Account webhook'],
    [
      { object: 'whatsapp_business_account', entry: 'x' },
      'not a WhatsApp Business Account webhook',
    ],
    [{ object: 'whatsapp_business_account', entry: [] }, 'webhook without changes'],
    [{ object: 'whatsapp_business_account', entry: [7] }, 'malformed entry'],
    [{ object: 'whatsapp_business_account', entry: [{ changes: [null] }] }, 'malformed change'],
    [webhook({ metadata: undefined }), 'malformed messages change'],
    [webhook({}), 'change without content'],
  ])('ignores garbage instead of throwing: %j', (payload, reason) => {
    expect(parseWhatsAppWebhook(payload)).toEqual([
      expect.objectContaining({ event: { type: 'ignored', reason } }),
    ]);
  });

  it('drops only the broken message of a batch', () => {
    const items = parseWhatsAppWebhook(
      webhook({
        contacts: [asha],
        messages: [
          { from: WA_ID, timestamp: '1764000000', type: 'text', text: { body: 'no id' } },
          { id: 'wamid.T', from: WA_ID, timestamp: 'yesterday', type: 'text', text: { body: 'x' } },
          // No sender on the message itself: the change's only contact is the sender.
          { id: 'wamid.N', timestamp: '1764000000', type: 'text', text: { body: 'who?' } },
          {
            id: 'wamid.OK',
            from: WA_ID,
            timestamp: '1764000000',
            type: 'text',
            text: { body: 'ok' },
          },
        ],
      }),
    );
    expect(items.map((item) => item.event.type)).toEqual([
      'ignored',
      'ignored',
      'message',
      'message',
    ]);
    expect(items[0]!.event).toEqual({ type: 'ignored', reason: 'malformed message' });
    expect(items[1]!.event).toEqual({ type: 'ignored', reason: 'malformed message' });
    expect(items[2]!.event).toMatchObject({ sender: { externalId: WA_ID } });
    expect(items[3]!.event).toMatchObject({ providerMessageId: 'wamid.OK' });
  });

  it('never throws on random junk', () => {
    // A tiny seeded generator, so a failure is reproducible.
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const keys = [
      'object',
      'entry',
      'changes',
      'field',
      'value',
      'metadata',
      'phone_number_id',
      'messages',
      'statuses',
      'errors',
      'contacts',
      'id',
      'from',
      'type',
      'text',
      'body',
      'timestamp',
      'status',
      'context',
      'interactive',
      'pricing',
      'code',
    ];
    const junk = (depth: number): unknown => {
      switch (rand(depth > 3 ? 4 : 7)) {
        case 0:
          return rand(2) === 0 ? 'whatsapp_business_account' : 'messages';
        case 1:
          return rand(10_000_000_000);
        case 2:
          return null;
        case 3:
          return String(rand(2_000_000_000));
        case 4:
          return Array.from({ length: rand(3) }, () => junk(depth + 1));
        default:
          return Object.fromEntries(
            Array.from({ length: rand(5) }, () => [keys[rand(keys.length)]!, junk(depth + 1)]),
          );
      }
    };
    for (let i = 0; i < 2_000; i += 1) {
      const payload = { object: 'whatsapp_business_account', entry: [junk(0), junk(0)] };
      const items = parseWhatsAppWebhook(payload);
      expect(items.length).toBeGreaterThan(0);
    }
  });
});

describe('whatsAppDedupKey', () => {
  it('is wa:<sha256 of the raw bytes>, stable, and different for any other bytes', () => {
    const body = Buffer.from(JSON.stringify(inbound('text', { text: { body: 'hi' } })));
    const key = whatsAppDedupKey(body);
    expect(key).toBe(`wa:${createHash('sha256').update(body).digest('hex')}`);
    expect(key).toMatch(/^wa:[0-9a-f]{64}$/);
    expect(whatsAppDedupKey(Buffer.from(body))).toBe(key);
    // Same JSON value, other bytes: a different delivery as far as the raw inbox knows.
    expect(whatsAppDedupKey(Buffer.from(`${body.toString()} `))).not.toBe(key);
  });
});

describe('classifyWhatsAppError (ARCHITECTURE §4.5, re-checked 24 Nov 2026)', () => {
  const api = (code: number | undefined, httpStatus = 400) =>
    new WhatsAppApiError('sendText', httpStatus, code, undefined, `(#${code}) test`);

  it.each([
    [new WhatsAppNetworkError('sendText', 'timed out'), { action: 'retry' }],
    [new Error('anything else'), { action: 'retry' }],
    [api(undefined, 502), { action: 'retry' }],
    [api(1, 500), { action: 'retry' }],
    [api(2, 503), { action: 'retry' }],
    [api(131000, 500), { action: 'retry' }],
    [api(131016, 503), { action: 'retry' }],
    [api(130429), { action: 'retry_after', seconds: 5 }],
    [api(131056), { action: 'retry_after', seconds: 30 }],
    [api(80007), { action: 'retry_after', seconds: 60 }],
    [api(131057), { action: 'retry_after', seconds: 60 }],
    [api(131047), { action: 'give_up', reason: 'window_closed' }],
    [api(131026), { action: 'give_up', reason: 'undeliverable' }],
    [api(131051), { action: 'give_up', reason: 'unsupported_type' }],
    [api(100), { action: 'give_up', reason: 'bad_request' }],
    [api(131008), { action: 'give_up', reason: 'bad_request' }],
    [api(131009), { action: 'give_up', reason: 'bad_request' }],
    [api(131048), { action: 'give_up', reason: 'spam_rate_limited' }],
    [api(131049), { action: 'give_up', reason: 'ecosystem_limited' }],
    [api(132000), { action: 'give_up', reason: 'template_error' }],
    [api(132015), { action: 'give_up', reason: 'template_error' }],
    [api(190, 401), { action: 'pause_channel', reason: 'token_rejected' }],
    [api(368, 403), { action: 'pause_channel', reason: 'account_restricted' }],
    [api(131031, 403), { action: 'pause_channel', reason: 'account_locked' }],
    [api(10, 403), { action: 'pause_channel', reason: 'permission_denied' }],
    [api(200), { action: 'pause_channel', reason: 'permission_denied' }],
    [api(131042), { action: 'pause_channel', reason: 'payment_issue' }],
    [api(999_999, 503), { action: 'retry' }],
    [api(999_999, 400), { action: 'give_up', reason: 'unknown_error' }],
    [api(undefined, 401), { action: 'pause_channel', reason: 'token_rejected' }],
    [api(undefined, 429), { action: 'retry_after', seconds: 60 }],
    [api(undefined, 200), { action: 'give_up', reason: 'unexpected_response' }],
  ])('%s', (error, expected) => {
    expect(classifyWhatsAppError(error)).toEqual(expected);
  });

  it('classifies the codes of failed status webhooks too, and returns fresh objects', () => {
    expect(classifyWhatsAppErrorCode(131026)).toEqual({
      action: 'give_up',
      reason: 'undeliverable',
    });
    expect(classifyWhatsAppErrorCode(424242)).toBeUndefined();
    expect(classifyWhatsAppErrorCode(131047)).not.toBe(classifyWhatsAppErrorCode(131047));
  });
});

describe('WhatsApp formatting', () => {
  it('turns Markdown that WhatsApp would print literally into WhatsApp formatting', () => {
    expect(toWhatsAppText('**Order 1042** is on its way')).toBe('*Order 1042* is on its way');
    expect(toWhatsAppText('# Delivery\nTwo days.')).toBe('*Delivery*\nTwo days.');
    expect(toWhatsAppText('## **Return** policy ##')).toBe('*Return policy*');
    expect(toWhatsAppText('[Track it](https://shop.in/t/1042) now')).toBe(
      'Track it: https://shop.in/t/1042 now',
    );
    expect(toWhatsAppText('[https://shop.in](https://shop.in)')).toBe('https://shop.in');
  });

  it("leaves WhatsApp's own formatting and stray asterisks alone", () => {
    const text = '*bold* _italic_ ~gone~ `code`\n- one\n- two\n#hashtag\n5 ** 2 = 25';
    expect(toWhatsAppText(text)).toBe(text);
  });

  it('keeps a reply that fits in one message', () => {
    expect(splitWhatsAppText('  Hello!  ')).toEqual(['Hello!']);
    expect(splitWhatsAppText('   ')).toEqual([]);
    expect(splitWhatsAppText('a'.repeat(WHATSAPP_LIMITS.maxTextLength))).toHaveLength(1);
  });

  it('splits on a paragraph break, then a line or word break, into at most 2 messages', () => {
    expect(splitWhatsAppText('First para.\n\nSecond para here.', 20)).toEqual([
      'First para.',
      'Second para here.',
    ]);
    expect(splitWhatsAppText('one two three four five six', 15)).toEqual([
      'one two three',
      'four five six',
    ]);
    const long = `${'word '.repeat(700)}\n\n${'more '.repeat(300)}`;
    const parts = splitWhatsAppText(long);
    expect(parts).toHaveLength(2);
    expect(parts.every((part) => part.length <= WHATSAPP_LIMITS.maxTextLength)).toBe(true);
    expect(parts[0]).toMatch(/word$/);
    expect(parts[1]).toMatch(/^more/);
    // No paragraph break within the limit: the latest word break instead.
    const parts2 = splitWhatsAppText(`${'word '.repeat(900)}\n\n${'more '.repeat(100)}`);
    expect(parts2.map((part) => part.length <= WHATSAPP_LIMITS.maxTextLength)).toEqual([
      true,
      true,
    ]);
    expect(parts2[0]!.length).toBeGreaterThan(4_000);
  });

  it('cuts a reply longer than two messages short, ending on a word', () => {
    const parts = splitWhatsAppText('lorem ipsum '.repeat(1_000));
    expect(parts).toHaveLength(2);
    expect(parts.every((part) => part.length <= WHATSAPP_LIMITS.maxTextLength)).toBe(true);
    expect(parts[1]).toMatch(/[a-z]…$/);
  });

  it('never splits an emoji in half', () => {
    const parts = splitWhatsAppText('😀'.repeat(8), 5);
    expect(parts.join('')).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(parts.every((part) => part.length <= 5)).toBe(true);
  });

  it('renders Markdown into WhatsApp messages in one step', () => {
    expect(renderWhatsAppText('**Hi** [there](https://x.in)')).toEqual([
      '*Hi* there: https://x.in',
    ]);
  });
});

describe('createWhatsAppClient', () => {
  interface Seen {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    body: string;
  }
  let server: Server;
  let baseUrl: string;
  let seen: Seen[] = [];
  let respond: (req: Seen) => { status: number; body: string; delayMs?: number };
  // Built at runtime so secret scanners never see a token-shaped literal in the repo.
  const accessToken = `test-${randomBytes(24).toString('hex')}`;
  const client = (options: { timeoutMs?: number; base?: string } = {}) =>
    createWhatsAppClient({
      baseUrl: options.base ?? baseUrl,
      apiVersion: WHATSAPP_GRAPH_API_VERSION,
      phoneNumberId: PHONE_NUMBER_ID,
      accessToken,
      timeoutMs: options.timeoutMs,
    });
  const json = (status: number, body: unknown) => () => ({ status, body: JSON.stringify(body) });
  const graphError = (status: number, error: Record<string, unknown>) =>
    json(status, { error: { type: 'OAuthException', fbtrace_id: 'AbCdEf123', ...error } });
  const bodyOf = (req: Seen) => JSON.parse(req.body) as Record<string, unknown>;
  const leaks = (error: unknown) =>
    JSON.stringify(error) + String(error) + ((error as Error).stack ?? '');

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const request: Seen = {
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        seen.push(request);
        const answer = respond(request);
        const send = () => {
          res.statusCode = answer.status;
          res.setHeader('content-type', 'application/json');
          res.end(answer.body);
        };
        if (answer.delayMs) setTimeout(send, answer.delayMs);
        else send();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graph`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen = [];
    respond = json(200, {});
  });

  it('sends text to a phone number with the token only in the Authorization header', async () => {
    respond = json(200, {
      messaging_product: 'whatsapp',
      contacts: [{ input: WA_ID, wa_id: WA_ID }],
      messages: [{ id: 'wamid.SENT1' }],
    });
    await expect(client().sendText({ to: WA_ID, text: 'Your order ships today' })).resolves.toEqual(
      {
        wamid: 'wamid.SENT1',
      },
    );
    const [req] = seen;
    expect(req).toMatchObject({ method: 'POST', url: `/graph/v27.0/${PHONE_NUMBER_ID}/messages` });
    expect(req!.headers.authorization).toBe(`Bearer ${accessToken}`);
    expect(req!.headers['content-type']).toBe('application/json');
    expect(req!.url).not.toContain(accessToken);
    expect(bodyOf(req!)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: WA_ID,
      type: 'text',
      text: { body: 'Your order ships today', preview_url: false },
    });
  });

  it('addresses a BSUID with `recipient` and quotes the message it replies to', async () => {
    respond = json(200, { messages: [{ id: 'wamid.SENT2' }] });
    await client().sendText({ to: BSUID, text: 'Hi', replyToMessageId: 'wamid.IN1' });
    expect(bodyOf(seen[0]!)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      recipient: BSUID,
      context: { message_id: 'wamid.IN1' },
      type: 'text',
      text: { body: 'Hi', preview_url: false },
    });
  });

  it('sends an approved template with its body parameters, in order (docs/BOOKINGS.md §15)', async () => {
    respond = json(200, { messages: [{ id: 'wamid.TPL1' }] });
    await expect(
      client().sendTemplate({
        to: WA_ID,
        name: 'booking_reminder',
        language: 'en_US',
        bodyParameters: ['5-a-side match', 'tomorrow, Mon 30 Nov, 6–7 pm', 'Turf A', 'BK-UCAZ'],
      }),
    ).resolves.toEqual({ wamid: 'wamid.TPL1' });
    expect(bodyOf(seen[0]!)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: WA_ID,
      type: 'template',
      template: {
        name: 'booking_reminder',
        language: { code: 'en_US' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: '5-a-side match' },
              { type: 'text', text: 'tomorrow, Mon 30 Nov, 6–7 pm' },
              { type: 'text', text: 'Turf A' },
              { type: 'text', text: 'BK-UCAZ' },
            ],
          },
        ],
      },
    });
    // No blanks: no components at all.
    await client().sendTemplate({ to: BSUID, name: 'hello', language: 'hi', bodyParameters: [] });
    expect(bodyOf(seen[1]!)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      recipient: BSUID,
      type: 'template',
      template: { name: 'hello', language: { code: 'hi' } },
    });
  });

  it("refuses a template name or language WhatsApp Manager couldn't have, before sending", async () => {
    for (const [name, language] of [
      ['Booking Reminder', 'en'],
      ['booking-reminder', 'en'],
      ['booking_reminder', 'english'],
      ['booking_reminder', 'en_us'],
    ]) {
      await expect(
        client().sendTemplate({ to: WA_ID, name: name!, language: language!, bodyParameters: [] }),
      ).rejects.toThrow(/invalid WhatsApp template/);
    }
    expect(seen).toEqual([]);
  });

  it('makes a template parameter one line, never empty, and short enough', () => {
    expect(templateParameter('  Rain\n\nagain\t     today ')).toBe('Rain again today');
    expect(templateParameter(' \n ')).toBe('-');
    const long = templateParameter(`${'word '.repeat(200)}end`, 100);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith('…')).toBe(true);
    expect(long).not.toMatch(/\s{2}|[\n\t]/);
  });

  it('marks a message read, with the typing indicator when asked', async () => {
    respond = json(200, { success: true });
    await client().markRead({ messageId: 'wamid.IN1', typing: true });
    await client().markRead({ messageId: 'wamid.IN2' });
    expect(bodyOf(seen[0]!)).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.IN1',
      typing_indicator: { type: 'text' },
    });
    expect(bodyOf(seen[1]!)).not.toHaveProperty('typing_indicator');
  });

  it("reads the phone number's details to check credentials", async () => {
    respond = json(200, {
      display_phone_number: DISPLAY_PHONE,
      verified_name: 'Shah Electronics',
      id: PHONE_NUMBER_ID,
    });
    await expect(client().getPhoneNumber()).resolves.toEqual({
      id: PHONE_NUMBER_ID,
      displayPhoneNumber: DISPLAY_PHONE,
      verifiedName: 'Shah Electronics',
    });
    expect(seen[0]).toMatchObject({
      method: 'GET',
      url: `/graph/v27.0/${PHONE_NUMBER_ID}?fields=display_phone_number,verified_name`,
      body: '',
    });
  });

  it("turns Meta's error into a typed error with code, subcode, details and trace ID", async () => {
    respond = graphError(400, {
      message: '(#131047) Re-engagement message',
      code: 131047,
      error_subcode: 2494010,
      error_data: { messaging_product: 'whatsapp', details: 'More than 24 hours have passed' },
    });
    const error = await client()
      .sendText({ to: WA_ID, text: 'late' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WhatsAppApiError);
    expect(error).toMatchObject({
      method: 'sendText',
      httpStatus: 400,
      code: 131047,
      subcode: 2494010,
      apiMessage: '(#131047) Re-engagement message',
      details: 'More than 24 hours have passed',
      fbtraceId: 'AbCdEf123',
    });
    expect(classifyWhatsAppError(error)).toEqual({ action: 'give_up', reason: 'window_closed' });
  });

  it('never puts the token or the URL into an error, even when the server echoes it', async () => {
    respond = graphError(401, {
      message: `Invalid OAuth access token - Cannot parse access token ${accessToken}`,
      code: 190,
      error_data: { details: `token ${accessToken} expired` },
    });
    const error = await client()
      .sendText({ to: WA_ID, text: 'x' })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 190, httpStatus: 401 });
    expect(leaks(error)).not.toContain(accessToken);
    expect(leaks(error)).not.toContain(baseUrl);
    expect((error as WhatsAppApiError).apiMessage).toContain('[redacted]');
  });

  it('reports non-JSON answers and 2xx answers without a wamid as API errors', async () => {
    respond = () => ({ status: 502, body: '<html>Bad Gateway</html>' });
    const gateway = await client()
      .sendText({ to: WA_ID, text: 'x' })
      .catch((e: unknown) => e);
    expect(gateway).toMatchObject({ httpStatus: 502, code: undefined });
    expect(classifyWhatsAppError(gateway)).toEqual({ action: 'retry' });

    respond = json(200, { messaging_product: 'whatsapp' });
    const noId = await client()
      .sendText({ to: WA_ID, text: 'x' })
      .catch((e: unknown) => e);
    expect(noId).toMatchObject({ httpStatus: 200, apiMessage: 'response had no message id' });
    expect(classifyWhatsAppError(noId)).toEqual({
      action: 'give_up',
      reason: 'unexpected_response',
    });

    respond = json(200, { success: false });
    await expect(client().markRead({ messageId: 'wamid.X' })).rejects.toBeInstanceOf(
      WhatsAppApiError,
    );
  });

  it('reports unreachable servers and timeouts as network errors, without the token', async () => {
    const unreachable = await client({ base: 'http://127.0.0.1:1' })
      .sendText({ to: WA_ID, text: 'x' })
      .catch((e: unknown) => e);
    expect(unreachable).toBeInstanceOf(WhatsAppNetworkError);
    expect(leaks(unreachable)).not.toContain(accessToken);

    respond = () => ({ status: 200, body: '{}', delayMs: 2_000 });
    const slow = await client({ timeoutMs: 100 })
      .sendText({ to: WA_ID, text: 'x' })
      .catch((e: unknown) => e);
    expect(slow).toBeInstanceOf(WhatsAppNetworkError);
    expect(slow).toMatchObject({ method: 'sendText', reason: 'timed out' });
    expect(classifyWhatsAppError(slow)).toEqual({ action: 'retry' });
  });

  it('refuses a version or phone number ID that could change the URL path', () => {
    const options = { baseUrl: 'http://x', apiVersion: 'v27.0', phoneNumberId: '1', accessToken };
    expect(() => createWhatsAppClient({ ...options, apiVersion: '../v27.0' })).toThrow(/version/);
    expect(() => createWhatsAppClient({ ...options, phoneNumberId: '1/../me' })).toThrow(/phone/);
    expect(() => createWhatsAppClient({ ...options, accessToken: '' })).toThrow(/token/);
  });
});
