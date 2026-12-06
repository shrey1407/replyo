import { randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// mock-channels doesn't depend on @replyo/channels; the fake must satisfy the real adapter.
import {
  answerVerifyChallenge,
  BSUID_PATTERN,
  classifyWhatsAppError,
  classifyWhatsAppErrorCode,
  createWhatsAppClient,
  parseWhatsAppWebhook,
  verifyWhatsAppSignature,
  WhatsAppApiError,
  whatsAppDedupKey,
  type WhatsAppWebhookItem,
} from '../../../packages/channels/src/whatsapp/index.js';
import { FakeWhatsApp, whatsAppFakeRouter } from '../src/whatsapp-fake.js';

const fake = new FakeWhatsApp();
const app = express();
app.use(whatsAppFakeRouter(fake));

const PHONE_NUMBER_ID = '106540352242922';
const WA_ID = '919876543210';
// Built at runtime so secret scanners never see a token-shaped literal in the repo.
const accessToken = `test-${randomBytes(24).toString('hex')}`;
const appSecret = randomBytes(16).toString('hex');
const verifyToken = randomBytes(12).toString('hex');

const graph = (path = '/messages') => `/graph/v27.0/${PHONE_NUMBER_ID}${path}`;
const control = (path: string) => `/_control/whatsapp/${PHONE_NUMBER_ID}/${path}`;

interface Received {
  headers: IncomingHttpHeaders;
  raw: Buffer;
}
interface Injected {
  id: string;
  delivered: boolean;
  attempts: number;
  error?: string;
}
interface GraphBody {
  error?: { code?: number; error_subcode?: number; error_data?: { details?: string } };
  messages?: { id: string }[];
  contacts?: Record<string, string>[];
  success?: boolean;
}
const graphBody = (res: { body: unknown }) => res.body as GraphBody;

/** The business's webhook endpoint: answers Meta's handshake with the adapter's own code. */
let target: Server;
let targetUrl: string;
let received: Received[] = [];
/** HTTP statuses for the next POSTs, in order; 200 after that. */
let answers: number[] = [];

beforeAll(async () => {
  target = createServer((req, res) => {
    if (req.method === 'GET') {
      const query = Object.fromEntries(new URL(req.url ?? '/', 'http://x').searchParams);
      const challenge = answerVerifyChallenge(query, verifyToken);
      res.writeHead(challenge === undefined ? 403 : 200, { 'content-type': 'text/plain' });
      res.end(challenge ?? '');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, raw: Buffer.concat(chunks) });
      res.writeHead(answers.shift() ?? 200).end();
    });
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}/webhooks/whatsapp/t/k1`;
});

afterAll(async () => {
  target.closeAllConnections();
  await new Promise<void>((resolve) => target.close(() => resolve()));
});

beforeEach(() => {
  fake.reset();
  received = [];
  answers = [];
});

// Receipts are delivered in the background: let them land before the next test.
afterEach(() => fake.settled());

const register = async () => {
  const res = await request(app)
    .post(control('webhook'))
    .send({ url: targetUrl, appSecret, verifyToken });
  expect(res.status).toBe(201);
};

const say = async (input: Record<string, unknown>) => {
  const res = await request(app)
    .post(control('inbound'))
    .send({ from: WA_ID, ...input });
  expect(res.status).toBe(201);
  return res.body as Injected;
};

const send = (body: Record<string, unknown> = {}, token = accessToken) =>
  request(app)
    .post(graph())
    .set('authorization', `Bearer ${token}`)
    .send({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: WA_ID,
      type: 'text',
      text: { body: 'Your order ships today' },
      ...body,
    });

const itemsOf = (delivery: Received): WhatsAppWebhookItem[] =>
  parseWhatsAppWebhook(JSON.parse(delivery.raw.toString('utf8')));
const eventOf = (delivery: Received) => itemsOf(delivery)[0]!.event;

describe('fake WhatsApp: webhook setup', () => {
  it("registers a webhook only after Meta's GET handshake succeeds", async () => {
    const wrong = await request(app)
      .post(control('webhook'))
      .send({ url: targetUrl, appSecret, verifyToken: 'not-the-token' });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toEqual({ verified: false, error: 'verification answered HTTP 403' });
    expect((await say({ text: 'hi' })).delivered).toBe(false);

    await register();
    const state = await request(app).get(control('webhook'));
    expect(state.body).toMatchObject({ url: targetUrl, lastVerification: { verified: true } });
    expect(JSON.stringify(state.body)).not.toContain(appSecret);
    expect(JSON.stringify(state.body)).not.toContain(verifyToken);
  });

  it('keeps the previous webhook when a new handshake fails, like Meta', async () => {
    await register();
    const res = await request(app)
      .post(control('webhook'))
      .send({ url: 'http://127.0.0.1:1/nowhere', appSecret, verifyToken });
    expect(res.body).toEqual({ verified: false, error: 'verification request failed' });
    expect((await say({ text: 'still here?' })).delivered).toBe(true);
  });
});

describe('fake WhatsApp: playing the customer', () => {
  it('delivers a message signed over the exact bytes, which the adapter verifies and parses', async () => {
    await register();
    const sent = await say({ name: 'Asha', text: 'नमस्ते 🙏 order kab aayega?' });
    expect(sent).toMatchObject({ delivered: true, attempts: 1 });
    expect(sent.id).toMatch(/^wamid\./);

    const [delivery] = received;
    const signature = delivery!.headers['x-hub-signature-256'] as string;
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWhatsAppSignature(delivery!.raw, signature, appSecret)).toBe(true);
    expect(verifyWhatsAppSignature(delivery!.raw, signature, 'another-secret')).toBe(false);
    // Like Meta: non-ASCII arrives \u-escaped, so re-serialised JSON would not verify (EC-A04).
    expect(delivery!.raw.toString('latin1')).toContain('\\u0928\\u092e');
    expect(delivery!.raw.toString('latin1')).toContain('\\ud83d\\ude4f');
    expect([...delivery!.raw].every((byte) => byte < 0x80)).toBe(true);

    const [item] = itemsOf(delivery!);
    expect(item).toMatchObject({
      phoneNumberId: PHONE_NUMBER_ID,
      event: {
        type: 'message',
        chat: { externalId: WA_ID, kind: 'private' },
        sender: { externalId: WA_ID, displayName: 'Asha' },
        providerMessageId: sent.id,
        kind: 'text',
        text: 'नमस्ते 🙏 order kab aayega?',
        forwarded: false,
      },
    });
    expect(item!.bsuid).toMatch(BSUID_PATTERN);
  });

  it('builds the other message types the way Meta does', async () => {
    await register();
    await say({ type: 'image', caption: 'is this in stock?' });
    await say({ type: 'audio' });
    await say({ type: 'document', caption: 'bill', filename: 'bill.pdf' });
    await say({ type: 'location', location: { latitude: 19.07, longitude: 72.87, name: 'Shop' } });
    await say({
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'track', title: 'Track order' } },
      replyTo: 'wamid.OURS',
    });
    await say({ type: 'reaction', reaction: { message_id: 'wamid.OURS', emoji: '👍' } });
    await say({ type: 'unsupported', unsupported: { type: 'poll_creation' } });
    await say({ text: 'forward this', forwarded: true });

    expect(received.map(eventOf)).toMatchObject([
      { kind: 'image', text: 'is this in stock?' },
      { kind: 'voice' },
      { kind: 'document', text: 'bill' },
      { kind: 'location' },
      { kind: 'text', text: 'Track order', forwarded: false },
      { type: 'ignored', reason: 'reaction' },
      { kind: 'unsupported' },
      { kind: 'text', forwarded: true },
    ]);
    const image = JSON.parse(received[0]!.raw.toString('utf8')) as {
      entry: { changes: { value: { messages: { image: Record<string, unknown> }[] } }[] }[];
    };
    expect(image.entry[0]!.changes[0]!.value.messages[0]!.image).toMatchObject({
      caption: 'is this in stock?',
      mime_type: 'image/jpeg',
      id: expect.stringMatching(/^\d+$/) as unknown,
    });
  });

  it('can play a username customer whose phone number Meta leaves out', async () => {
    await register();
    await say({ text: 'hi', username: 'ravi.k', phoneHidden: true, from: '919812345678' });
    const [item] = itemsOf(received[0]!);
    expect(item!.bsuid).toMatch(BSUID_PATTERN);
    expect(item!.event).toMatchObject({
      sender: { externalId: item!.bsuid, username: 'ravi.k' },
    });
    expect(received[0]!.raw.toString()).not.toContain('919812345678');
  });

  it('retries a failing webhook, then gives up after a few attempts', async () => {
    await register();
    answers = [500, 503];
    expect(await say({ text: 'third time lucky' })).toMatchObject({
      delivered: true,
      attempts: 3,
    });
    expect(new Set(received.map((r) => r.raw.toString())).size).toBe(1);

    answers = [500, 500, 500];
    expect(await say({ text: 'never arrives' })).toMatchObject({
      delivered: false,
      attempts: 3,
      error: 'webhook answered HTTP 500',
    });
    expect((await request(app).get(control('webhook'))).body).toMatchObject({
      lastDeliveryError: 'webhook answered HTTP 500',
    });
  });

  it('re-delivers the same bytes when given an existing id, so the dedupe key matches (EC-A01)', async () => {
    await register();
    const first = await say({ text: 'only once please' });
    const again = await say({ id: first.id });
    expect(again).toMatchObject({ id: first.id, delivered: true });
    expect(received).toHaveLength(2);
    expect(whatsAppDedupKey(received[1]!.raw)).toBe(whatsAppDedupKey(received[0]!.raw));
  });

  it('rejects control input it cannot turn into a webhook', async () => {
    const noSender = await request(app).post(control('inbound')).send({ text: 'hi' });
    expect(noSender.status).toBe(400);
    expect((await request(app).post(control('inbound')).send({ from: WA_ID })).status).toBe(400);
    const noObject = await request(app)
      .post(control('inbound'))
      .send({ from: WA_ID, type: 'location' });
    expect(noObject.body).toEqual({ error: 'give the "location" object for a location message' });
    const badJson = await request(app)
      .post(control('inbound'))
      .set('content-type', 'application/json')
      .send('{"from":');
    expect(badJson.status).toBe(400);
    expect(badJson.body).toEqual({ error: 'invalid JSON' });
    expect((await request(app).post('/_control/whatsapp/abc/inbound').send({})).status).toBe(400);
  });
});

describe('fake WhatsApp: Graph API', () => {
  it('sends text, returns a wamid and records the call without the token', async () => {
    await say({ text: 'hi' });
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      messaging_product: 'whatsapp',
      contacts: [{ input: WA_ID, wa_id: WA_ID }],
      messages: [{ id: expect.stringMatching(/^wamid\./) as unknown }],
    });
    const calls = await request(app).get(control('calls')).query({ method: 'sendMessage' });
    expect(calls.body).toMatchObject([
      {
        method: 'sendMessage',
        version: 'v27.0',
        status: 200,
        wamid: graphBody(res).messages![0]!.id,
        params: { to: WA_ID, text: { body: 'Your order ships today' } },
      },
    ]);
    expect(JSON.stringify(calls.body)).not.toContain(accessToken);
  });

  it('refuses a missing or empty bearer token with code 190, like Graph', async () => {
    const none = await request(app).post(graph()).send({ messaging_product: 'whatsapp' });
    expect(none.status).toBe(401);
    expect(graphBody(none).error?.code).toBe(190);
    const empty = await request(app)
      .post(graph())
      .set('authorization', 'Bearer ')
      .send({ messaging_product: 'whatsapp' });
    expect(empty.status).toBe(401);
    expect(fake.calls(PHONE_NUMBER_ID).map((call) => call.status)).toEqual([401, 401]);
  });

  it('only sends free-form messages within 24 h of the customer writing (131047)', async () => {
    const before = await send();
    expect(before.status).toBe(400);
    expect(graphBody(before).error?.code).toBe(131047);

    await say({ text: 'an old message', timestamp: Math.floor(Date.now() / 1000) - 25 * 3600 });
    expect(graphBody(await send()).error?.code).toBe(131047);

    const template = await send({
      type: 'template',
      template: { name: 'order_update', language: { code: 'en' } },
    });
    expect(template.status).toBe(200);

    await say({ text: 'hello again' });
    expect((await send()).status).toBe(200);
  });

  it('validates what Meta validates', async () => {
    await say({ text: 'hi' });
    const tooLong = await send({ text: { body: 'x'.repeat(4097) } });
    expect(graphBody(tooLong).error?.code).toBe(100);
    expect(graphBody(await send({ text: { body: ' ' } })).error?.code).toBe(100);
    expect(graphBody(await send({ to: 'not-a-number' })).error?.code).toBe(100);
    expect(graphBody(await send({ type: 'hologram' })).error?.code).toBe(131051);
    expect(graphBody(await send({ messaging_product: 'sms' })).error?.code).toBe(100);
    const badJson = await request(app)
      .post(graph())
      .set('authorization', `Bearer ${accessToken}`)
      .set('content-type', 'application/json')
      .send('{"messaging_product":');
    expect(badJson.status).toBe(400);
    expect(graphBody(badJson).error?.code).toBe(100);
  });

  it('checks a template message the way Meta does (docs/BOOKINGS.md §15)', async () => {
    const template = (fields: Record<string, unknown>) =>
      send({
        type: 'template',
        template: {
          name: 'booking_reminder',
          language: { code: 'en' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: '5-a-side match' }] }],
          ...fields,
        },
      });
    // Any time: no 24-hour window for templates.
    expect((await template({})).status).toBe(200);
    expect(graphBody(await template({ language: undefined })).error?.code).toBe(100);
    expect(graphBody(await template({ name: 'Booking Reminder' })).error?.code).toBe(100);
    const twoLines = await template({
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Rain\nagain' }] }],
    });
    expect(graphBody(twoLines).error).toMatchObject({
      code: 100,
      error_data: {
        details: 'Param text cannot have new-line/tab characters or more than 4 consecutive spaces',
      },
    });
    const spaced = await template({
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'a     b' }] }],
    });
    expect(graphBody(spaced).error?.code).toBe(100);
    const empty = await template({
      components: [{ type: 'body', parameters: [{ type: 'text', text: ' ' }] }],
    });
    expect(graphBody(empty).error?.code).toBe(100);
  });

  it('once templates are approved, sends only those, with their own number of blanks', async () => {
    const approve = await request(app)
      .post(control('templates'))
      .send({ name: 'booking_reminder', language: 'en', bodyParameters: 2 });
    expect(approve.status).toBe(204);
    expect(
      (await request(app).post(control('templates')).send({ name: 'Bad Name', language: 'en' }))
        .status,
    ).toBe(400);
    const parameters = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ type: 'text', text: `p${i + 1}` }));
    const template = (name: string, code: string, n: number) =>
      send({
        type: 'template',
        template: {
          name,
          language: { code },
          components: [{ type: 'body', parameters: parameters(n) }],
        },
      });
    expect((await template('booking_reminder', 'en', 2)).status).toBe(200);
    expect(graphBody(await template('booking_reminder', 'hi', 2)).error?.code).toBe(132001);
    expect(graphBody(await template('booking_update', 'en', 2)).error?.code).toBe(132001);
    expect(graphBody(await template('booking_reminder', 'en', 3)).error).toMatchObject({
      code: 132000,
      error_data: { details: expect.stringContaining('(3) does not match') as unknown },
    });
    expect(classifyWhatsAppErrorCode(132001)).toEqual({
      action: 'give_up',
      reason: 'template_error',
    });
  });

  it('sends sent, delivered and read receipts, with pricing on delivered', async () => {
    await register();
    await say({ text: 'hi', name: 'Asha' });
    const wamid = graphBody(await send()).messages![0]!.id;
    await fake.settled();

    const receipts = received.slice(1);
    expect(
      receipts.every((r) =>
        verifyWhatsAppSignature(r.raw, r.headers['x-hub-signature-256'] as string, appSecret),
      ),
    ).toBe(true);
    expect(receipts.map(eventOf)).toMatchObject([
      { type: 'wa_status', providerMessageId: wamid, status: 'sent', recipientId: WA_ID },
      {
        status: 'delivered',
        pricing: {
          billable: false,
          pricingModel: 'PMP',
          category: 'service',
          type: 'free_customer_service',
          subtype: 'free_tier',
        },
      },
      { status: 'read' },
    ]);
  });

  it('can switch receipts off', async () => {
    await register();
    await say({ text: 'hi' });
    await request(app).post(control('statuses')).send({ enabled: false }).expect(204);
    await send().expect(200);
    await fake.settled();
    expect(received).toHaveLength(1);
    expect((await request(app).post(control('statuses')).send({})).status).toBe(400);
  });

  it('marks messages read with the typing indicator, and refuses wamids it never sent us', async () => {
    const { id } = await say({ text: 'hi' });
    const read = await request(app)
      .post(graph())
      .set('authorization', `Bearer ${accessToken}`)
      .send({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: id,
        typing_indicator: { type: 'text' },
      });
    expect(read.body).toEqual({ success: true });
    const unknown = await request(app)
      .post(graph())
      .set('authorization', `Bearer ${accessToken}`)
      .send({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.MADE_UP' });
    expect(graphBody(unknown).error?.code).toBe(131009);
    expect(fake.calls(PHONE_NUMBER_ID, 'markRead')).toMatchObject([
      { status: 200, params: { message_id: id, typing_indicator: { type: 'text' } } },
      { status: 400, errorCode: 131009 },
    ]);
  });

  it('injects failures with an HTTP status, code, subcode and a count', async () => {
    await say({ text: 'hi' });
    await request(app)
      .post(control('failures'))
      .send({
        method: 'sendMessage',
        httpStatus: 400,
        code: 130429,
        subcode: 2494055,
        message: '(#130429) Rate limit hit',
        details: 'Cloud API message throughput has been reached.',
        times: 2,
      })
      .expect(204);
    for (let i = 0; i < 2; i += 1) {
      const limited = await send();
      expect(limited.status).toBe(400);
      expect(graphBody(limited).error).toMatchObject({
        code: 130429,
        error_subcode: 2494055,
        error_data: { details: 'Cloud API message throughput has been reached.' },
      });
    }
    expect((await send()).status).toBe(200);
    const bad = await request(app).post(control('failures')).send({ method: 'nope', code: 1 });
    expect(bad.status).toBe(400);
  });

  it('can fail a send later, through a failed status webhook, as Meta often does', async () => {
    await register();
    await say({ text: 'hi' });
    fake.injectFailure(PHONE_NUMBER_ID, {
      method: 'sendMessage',
      httpStatus: 400,
      code: 131026,
      message: 'Message undeliverable',
      asStatus: true,
    });
    const wamid = graphBody(await send().expect(200)).messages![0]!.id;
    await fake.settled();
    expect(received).toHaveLength(2);
    const failed = eventOf(received[1]!);
    expect(failed).toMatchObject({
      type: 'wa_status',
      providerMessageId: wamid,
      status: 'failed',
      recipientId: WA_ID,
      errors: [{ code: 131026, title: 'Message undeliverable' }],
    });
    expect(received[1]!.raw.toString()).not.toContain('"contacts"');
    expect(classifyWhatsAppErrorCode(131026)).toEqual({
      action: 'give_up',
      reason: 'undeliverable',
    });
  });

  it("answers the phone number's details", async () => {
    const res = await request(app)
      .get(graph(''))
      .query({ fields: 'display_phone_number,verified_name' })
      .set('authorization', `Bearer ${accessToken}`);
    expect(res.body).toEqual({
      display_phone_number: expect.stringMatching(/^1555\d{7}$/) as unknown,
      verified_name: 'Mock Business',
      id: PHONE_NUMBER_ID,
    });
  });

  it('forgets everything on reset', async () => {
    await register();
    await say({ text: 'hi' });
    await request(app).post('/_control/whatsapp/reset').expect(204);
    expect((await request(app).get(control('calls'))).body).toEqual([]);
    expect((await request(app).get(control('webhook'))).body).toEqual({});
    expect(graphBody(await send()).error?.code).toBe(131047);
  });
});

describe('fake WhatsApp with the real client (contract)', () => {
  let server: Server;
  let client: ReturnType<typeof createWhatsAppClient>;

  beforeAll(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    client = createWhatsAppClient({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/graph`,
      apiVersion: 'v27.0',
      phoneNumberId: PHONE_NUMBER_ID,
      accessToken,
    });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('checks credentials, sends, replies to a BSUID and marks read', async () => {
    await expect(client.getPhoneNumber()).resolves.toMatchObject({
      id: PHONE_NUMBER_ID,
      verifiedName: 'Mock Business',
    });

    const early = await client.sendText({ to: WA_ID, text: 'hello?' }).catch((e: unknown) => e);
    expect(early).toBeInstanceOf(WhatsAppApiError);
    expect(classifyWhatsAppError(early)).toEqual({ action: 'give_up', reason: 'window_closed' });

    await register();
    const inbound = await say({ text: 'hi', username: 'asha', phoneHidden: true });
    const bsuid = itemsOf(received[0]!)[0]!.bsuid!;
    const { wamid } = await client.sendText({
      to: bsuid,
      text: 'Hi Asha!',
      replyToMessageId: inbound.id,
    });
    expect(wamid).toMatch(/^wamid\./);
    await client.markRead({ messageId: inbound.id, typing: true });
    await fake.settled();
    // Sent to a BSUID with the phone hidden: receipts carry the BSUID only.
    expect(eventOf(received[1]!)).toMatchObject({ status: 'sent', recipientId: bsuid });
    expect(fake.calls(PHONE_NUMBER_ID, 'sendMessage').at(-1)!.params).toMatchObject({
      recipient: bsuid,
      context: { message_id: inbound.id },
    });
  });

  it('maps injected errors to the right decisions, without leaking the token', async () => {
    await say({ text: 'hi' });
    fake.injectFailure(PHONE_NUMBER_ID, {
      method: 'sendMessage',
      httpStatus: 401,
      code: 190,
      message: 'Error validating access token: Session has expired',
    });
    const expired = await client.sendText({ to: WA_ID, text: 'x' }).catch((e: unknown) => e);
    expect(classifyWhatsAppError(expired)).toEqual({
      action: 'pause_channel',
      reason: 'token_rejected',
    });
    expect(JSON.stringify(expired) + String(expired)).not.toContain(accessToken);

    fake.injectFailure(PHONE_NUMBER_ID, { method: 'sendMessage', httpStatus: 400, code: 131056 });
    const paced = await client.sendText({ to: WA_ID, text: 'x' }).catch((e: unknown) => e);
    expect(classifyWhatsAppError(paced)).toEqual({ action: 'retry_after', seconds: 30 });
  });

  it('sends a template outside the 24 hours, billed as a utility message', async () => {
    await register();
    // They never wrote: only a template can reach them.
    const { wamid } = await client.sendTemplate({
      to: WA_ID,
      name: 'booking_reminder',
      language: 'en',
      bodyParameters: ['5-a-side match', 'tomorrow, Mon 30 Nov, 6–7 pm', 'Turf A', 'BK-UCAZ'],
    });
    expect(wamid).toMatch(/^wamid\./);
    await fake.settled();
    expect(received.map(eventOf)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'wa_status',
          providerMessageId: wamid,
          status: 'delivered',
          pricing: expect.objectContaining({ category: 'utility', billable: true }) as unknown,
        }),
      ]),
    );

    fake.approveTemplate(PHONE_NUMBER_ID, {
      name: 'booking_update',
      language: 'en',
      bodyParameters: 4,
    });
    const unknown = await client
      .sendTemplate({ to: WA_ID, name: 'booking_reminder', language: 'en', bodyParameters: [] })
      .catch((e: unknown) => e);
    expect(classifyWhatsAppError(unknown)).toEqual({ action: 'give_up', reason: 'template_error' });
  });
});
