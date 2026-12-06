import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import type { Logger } from '@replyo/observability';
import express, { Router, type NextFunction, type Request, type Response } from 'express';

/**
 * A fake WhatsApp Cloud API (D-034): the Graph calls Replyo makes, Meta's webhook handshake,
 * signed webhook deliveries with retries, automatic delivery receipts, the 24-hour window and
 * injectable failures. Control endpoints let tests (and you) play the customer.
 *
 * Template messages (docs/BOOKINGS.md §15) go out at any time, as on Meta, and are checked the
 * way Meta checks them: a name and a language, body parameters that are one line each. Once a
 * number has templates approved through the control API, only those go, with their own number of
 * parameters (#132001, #132000); a number with none approved takes any well-formed template, so
 * the local stack needs no setup.
 *
 * Shapes follow Meta's docs as checked on 24 Nov 2026 (links in packages/channels/src/whatsapp).
 * Graph API: `/graph/<version>/<phone number id>[/messages]`, so a client's base URL is
 * `<mock-channels>/graph`.
 */

export type WhatsAppGraphMethod = 'sendMessage' | 'markRead' | 'getPhoneNumber';

export interface WhatsAppRecordedCall {
  method: WhatsAppGraphMethod;
  version: string;
  /** The request body (POST) or query (GET). The access token is never recorded. */
  params: Record<string, unknown>;
  /** What the fake answered: HTTP status, and Meta's error code on failure. */
  status: number;
  errorCode?: number;
  wamid?: string;
  at: number;
}

export interface WhatsAppInjectedFailure {
  method: WhatsAppGraphMethod;
  httpStatus: number;
  code: number;
  subcode?: number;
  message?: string;
  details?: string;
  /** The send succeeds, then a `failed` status webhook carries the error, as Meta often does. */
  asStatus?: boolean;
  times?: number;
}

/** Plays a customer's message. Type-specific objects (`location`, `interactive`, …) pass as-is. */
export interface WhatsAppInboundInput {
  /** The customer's wa_id (phone number, digits only). */
  from: string;
  name?: string;
  /** A WhatsApp username; with `phoneHidden`, Meta leaves the phone number out (BSUID only). */
  username?: string;
  phoneHidden?: boolean;
  /** An existing wamid re-delivers that webhook, byte for byte, like Meta's retries. */
  id?: string;
  type?: string;
  text?: string;
  caption?: string;
  filename?: string;
  /** Audio only: false for an audio file instead of a voice note. */
  voice?: boolean;
  /** Media only: the file's bytes, base64 (served by GET /{media-id}'s URL); a stand-in if absent. */
  content_base64?: string;
  /** Quote one of our messages (context.from/id). */
  replyTo?: string;
  forwarded?: boolean;
  /** Unix seconds; defaults to now. An old timestamp doesn't open the 24-hour window. */
  timestamp?: number;
  [field: string]: unknown;
}

export interface WhatsAppDeliveryResult {
  id: string;
  delivered: boolean;
  attempts: number;
  error?: string;
  payload: unknown;
}

export interface WhatsAppWebhookState {
  url?: string;
  lastVerification?: { url: string; verified: boolean; error?: string; at: number };
  lastDeliveryError?: string;
}

/** A control request the fake can't act on: answered with 400. */
export class FakeWhatsAppInputError extends Error {}

interface Customer {
  waId: string;
  bsuid: string;
  name?: string;
  username?: string;
  phoneHidden: boolean;
  lastInboundAt: number;
}

interface Webhook {
  url: string;
  appSecret: string;
}

interface FakeNumber {
  id: string;
  wabaId: string;
  displayPhone: string;
  verifiedName: string;
  webhook?: Webhook;
  lastVerification?: WhatsAppWebhookState['lastVerification'];
  lastDeliveryError?: string;
  statusesEnabled: boolean;
  calls: WhatsAppRecordedCall[];
  failures: (WhatsAppInjectedFailure & { remaining: number })[];
  customers: Map<string, Customer>;
  /** Raw webhook bodies by wamid, so a re-delivery sends exactly the same bytes. */
  inbound: Map<string, string>;
  /** Free-form messages delivered so far. Meta's first 1,000 a month are free (D-021). */
  serviceDeliveries: number;
  /** Approved templates, "name:language" → how many body parameters; none: any template goes. */
  templates: Map<string, number>;
}

/** A template approved for a number, as a test sets it up (Meta: WhatsApp Manager's review). */
export interface WhatsAppApprovedTemplate {
  name: string;
  language: string;
  /** How many {{n}} its body has. */
  bodyParameters: number;
}

type GraphReply = readonly [number, Record<string, unknown>];

interface Sent {
  wamid: string;
  customer?: Customer;
  viaBsuid: boolean;
  template: boolean;
  failure?: WhatsAppInjectedFailure;
}

const PHONE_NUMBER_ID = /^\d{1,32}$/;
const API_VERSION = /^v\d{1,3}\.\d{1,2}$/;
const WA_ID = /^\d{6,15}$/;
const BSUID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;
const BEARER = /^Bearer\s+\S+$/i;
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
/** Meta's own words for a parameter that isn't one line (error #100). */
const ONE_LINE = 'Param text cannot have new-line/tab characters or more than 4 consecutive spaces';
const WINDOW_MS = 24 * 60 * 60 * 1000;
const FREE_TIER = 1000;
const MESSAGE_TYPES = new Set([
  'text',
  'template',
  'interactive',
  'image',
  'audio',
  'video',
  'document',
  'sticker',
  'location',
  'contacts',
  'reaction',
]);
const MEDIA_MIME: Record<string, string> = {
  image: 'image/jpeg',
  audio: 'audio/ogg; codecs=opus',
  video: 'video/mp4',
  document: 'application/pdf',
  sticker: 'image/webp',
};
/** Meta retries at once, then less and less often for 7 days; the fake gives up sooner. */
const RETRY_DELAYS_MS = [100, 300];
const STATUS_STEP_MS = 5;
const ERROR_CODES_URL =
  'https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const nowSeconds = () => Math.floor(Date.now() / 1000);
const digits = (count: number) =>
  Array.from({ length: count }, (_, i) => randomInt(i === 0 ? 1 : 0, 10)).join('');
const hashDigits = (text: string, count: number) =>
  BigInt(`0x${createHash('sha256').update(text).digest('hex').slice(0, 16)}`)
    .toString()
    .padStart(count, '7')
    .slice(0, count);

/** JSON as Meta sends (and signs) it: non-ASCII as \u escapes with lowercase hex. */
const metaJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u007f-￿]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

function graphError(
  httpStatus: number,
  code: number,
  message: string,
  extra: { subcode?: number; details?: string } = {},
): GraphReply {
  return [
    httpStatus,
    {
      error: {
        message,
        type: 'OAuthException',
        code,
        ...(extra.subcode !== undefined ? { error_subcode: extra.subcode } : {}),
        ...(extra.details !== undefined
          ? { error_data: { messaging_product: 'whatsapp', details: extra.details } }
          : {}),
        fbtrace_id: randomBytes(9).toString('base64url'),
      },
    },
  ];
}

const invalidParameter = (details: string) =>
  graphError(400, 100, '(#100) Invalid parameter', { details });

export class FakeWhatsApp {
  private readonly numbers = new Map<string, FakeNumber>();
  private readonly pending = new Set<Promise<unknown>>();
  /** Bumped by reset(), so receipts and retries from before it stop. */
  private epoch = 0;

  constructor(private readonly logger?: Logger) {}

  number(phoneNumberId: string): FakeNumber {
    let n = this.numbers.get(phoneNumberId);
    if (!n) {
      n = {
        id: phoneNumberId,
        wabaId: hashDigits(`waba:${phoneNumberId}`, 15),
        displayPhone: `1555${phoneNumberId.slice(-7).padStart(7, '0')}`,
        verifiedName: 'Mock Business',
        statusesEnabled: true,
        calls: [],
        failures: [],
        customers: new Map(),
        inbound: new Map(),
        serviceDeliveries: 0,
        templates: new Map(),
      };
      this.numbers.set(phoneNumberId, n);
    }
    return n;
  }

  reset(): void {
    this.epoch += 1;
    this.numbers.clear();
    this.media.clear();
  }

  /** Files customers "sent", by media ID: what GET /{media-id} and its download URL serve. */
  readonly media = new Map<string, { body: Buffer; mimeType: string }>();

  /** Resolves once every webhook delivery started so far (receipts included) has finished. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  calls(phoneNumberId: string, method?: string): WhatsAppRecordedCall[] {
    return this.number(phoneNumberId).calls.filter((call) => !method || call.method === method);
  }

  injectFailure(phoneNumberId: string, failure: WhatsAppInjectedFailure): void {
    this.number(phoneNumberId).failures.push({ ...failure, remaining: failure.times ?? 1 });
  }

  /** Approves a template for this number: from then on, only approved templates go out. */
  approveTemplate(phoneNumberId: string, template: WhatsAppApprovedTemplate): void {
    if (!TEMPLATE_NAME.test(template.name) || !TEMPLATE_LANGUAGE.test(template.language)) {
      throw new FakeWhatsAppInputError('name: a-z, 0-9 and _; language: like en or en_US');
    }
    if (!Number.isInteger(template.bodyParameters) || template.bodyParameters < 0) {
      throw new FakeWhatsAppInputError('bodyParameters must be a whole number');
    }
    this.number(phoneNumberId).templates.set(
      `${template.name}:${template.language}`,
      template.bodyParameters,
    );
  }

  setStatuses(phoneNumberId: string, enabled: boolean): void {
    this.number(phoneNumberId).statusesEnabled = enabled;
  }

  webhookState(phoneNumberId: string): WhatsAppWebhookState {
    const n = this.number(phoneNumberId);
    // Never the app secret or the verify token.
    return {
      url: n.webhook?.url,
      lastVerification: n.lastVerification,
      lastDeliveryError: n.lastDeliveryError,
    };
  }

  /**
   * Sets where webhooks go, after Meta's handshake: GET <url>?hub.mode=subscribe&
   * hub.challenge=…&hub.verify_token=…, which must answer 200 with the challenge. Like Meta, a
   * failed handshake leaves the previous webhook in place.
   */
  async registerWebhook(
    phoneNumberId: string,
    target: { url: string; appSecret: string; verifyToken: string },
    /**
     * Not Meta's behaviour: for seeding a local stack, where the webhook's server isn't up yet.
     * Deliveries are still signed, so the receiver still checks every one.
     */
    options: { skipVerification?: boolean } = {},
  ): Promise<{ verified: boolean; error?: string }> {
    let url: URL;
    try {
      url = new URL(target.url);
    } catch {
      throw new FakeWhatsAppInputError('url must be an absolute http(s) URL');
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new FakeWhatsAppInputError('url must be an absolute http(s) URL');
    }
    if (!target.appSecret || !target.verifyToken) {
      throw new FakeWhatsAppInputError('appSecret and verifyToken are required');
    }
    const n = this.number(phoneNumberId);
    if (options.skipVerification) {
      n.webhook = { url: target.url, appSecret: target.appSecret };
      return { verified: true };
    }
    const challenge = digits(10);
    url.searchParams.set('hub.mode', 'subscribe');
    url.searchParams.set('hub.challenge', challenge);
    url.searchParams.set('hub.verify_token', target.verifyToken);
    let error: string | undefined;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      const body = await response.text();
      if (response.status !== 200) error = `verification answered HTTP ${response.status}`;
      else if (body !== challenge) error = 'verification did not echo hub.challenge';
    } catch {
      error = 'verification request failed';
    }
    n.lastVerification = { url: target.url, verified: !error, error, at: Date.now() };
    if (error) return { verified: false, error };
    n.webhook = { url: target.url, appSecret: target.appSecret };
    return { verified: true };
  }

  /** Plays the customer: builds Meta's webhook for one message and delivers it, signed. */
  async injectInbound(
    phoneNumberId: string,
    input: WhatsAppInboundInput,
  ): Promise<WhatsAppDeliveryResult> {
    const n = this.number(phoneNumberId);
    if (input.id !== undefined && (typeof input.id !== 'string' || !input.id)) {
      throw new FakeWhatsAppInputError('id must be a wamid string');
    }
    const previous = input.id === undefined ? undefined : n.inbound.get(input.id);
    if (input.id !== undefined && previous !== undefined) {
      const payload: unknown = JSON.parse(previous);
      return { id: input.id, ...(await this.deliver(n, previous)), payload };
    }
    if (typeof input.from !== 'string' || !WA_ID.test(input.from)) {
      throw new FakeWhatsAppInputError('from must be a wa_id: 6 to 15 digits');
    }
    const customer = this.customer(n, input.from);
    if (typeof input.name === 'string') customer.name = input.name;
    if (typeof input.username === 'string') customer.username = input.username;
    if (typeof input.phoneHidden === 'boolean') customer.phoneHidden = input.phoneHidden;

    const id = input.id ?? `wamid.${randomBytes(30).toString('base64')}`;
    const seconds = typeof input.timestamp === 'number' ? input.timestamp : nowSeconds();
    const message = this.message(n, customer, input, id, seconds);
    const payload = this.envelope(n, {
      contacts: [this.contactBlock(customer, true)],
      messages: [message],
    });
    const body = metaJson(payload);
    n.inbound.set(id, body);
    customer.lastInboundAt = Math.max(customer.lastInboundAt, seconds * 1000);
    return { id, ...(await this.deliver(n, body)), payload };
  }

  /** One Graph API call. Returns [http status, body]. */
  handleGraph(request: {
    verb: 'GET' | 'POST';
    version: string;
    phoneNumberId: string;
    authorization?: string;
    query?: Record<string, unknown>;
    body?: unknown;
  }): GraphReply {
    const n = this.number(request.phoneNumberId);
    const body = isRecord(request.body) ? request.body : {};
    const method: WhatsAppGraphMethod =
      request.verb === 'GET'
        ? 'getPhoneNumber'
        : body.status === 'read'
          ? 'markRead'
          : 'sendMessage';
    const params = request.verb === 'GET' ? { ...request.query } : body;
    delete params.access_token; // the token goes in the header; never record it

    let sent: Sent | undefined;
    const reply = ((): GraphReply => {
      if (!BEARER.test(request.authorization ?? '')) {
        return graphError(401, 190, 'Invalid OAuth access token - Cannot parse access token');
      }
      if (!API_VERSION.test(request.version)) {
        return graphError(400, 100, `(#100) Unknown Graph API version: ${request.version}`);
      }
      const failure = n.failures.find((f) => f.method === method && f.remaining > 0);
      if (failure && !(failure.asStatus && method === 'sendMessage')) {
        failure.remaining -= 1;
        return graphError(
          failure.httpStatus,
          failure.code,
          failure.message ?? `(#${failure.code}) Injected failure`,
          { subcode: failure.subcode, details: failure.details },
        );
      }
      if (method === 'getPhoneNumber') return this.phoneNumberInfo(n, request.query);
      if (method === 'markRead') return this.markRead(n, body);
      const result = this.send(n, body);
      if ('wamid' in result) {
        sent = result;
        if (failure) {
          failure.remaining -= 1;
          sent.failure = failure;
        }
        return [
          200,
          {
            messaging_product: 'whatsapp',
            contacts: [
              result.viaBsuid
                ? { input: body.recipient, user_id: body.recipient }
                : { input: body.to, wa_id: String(body.to).replace(/^\+/, '') },
            ],
            messages: [{ id: result.wamid }],
          },
        ];
      }
      return result;
    })();

    const error = reply[1].error;
    n.calls.push({
      method,
      version: request.version,
      params,
      status: reply[0],
      errorCode: isRecord(error) && typeof error.code === 'number' ? error.code : undefined,
      wamid: sent?.wamid,
      at: Date.now(),
    });
    if (sent) this.sendReceipts(n, sent);
    return reply;
  }

  // ---- Graph API ----

  private phoneNumberInfo(n: FakeNumber, query: Record<string, unknown> = {}): GraphReply {
    const info: Record<string, unknown> = {
      display_phone_number: n.displayPhone,
      verified_name: n.verifiedName,
      code_verification_status: 'VERIFIED',
      quality_rating: 'GREEN',
      platform_type: 'CLOUD_API',
      name_status: 'APPROVED',
      throughput: { level: 'STANDARD' },
    };
    const fields =
      typeof query.fields === 'string'
        ? query.fields.split(',').map((field) => field.trim())
        : ['code_verification_status', 'display_phone_number', 'quality_rating', 'verified_name'];
    const answer: Record<string, unknown> = {};
    for (const field of fields) if (field in info) answer[field] = info[field];
    return [200, { ...answer, id: n.id }];
  }

  private markRead(n: FakeNumber, body: Record<string, unknown>): GraphReply {
    if (body.messaging_product !== 'whatsapp') {
      return graphError(400, 100, '(#100) The parameter messaging_product is required.');
    }
    if (typeof body.message_id !== 'string' || !body.message_id) {
      return graphError(400, 100, '(#100) The parameter message_id is required.');
    }
    // Catches marking our own outbound wamid, or a made-up one.
    if (!n.inbound.has(body.message_id)) {
      return graphError(400, 131009, '(#131009) Parameter value is not valid', {
        details: 'Invalid message_id',
      });
    }
    const typing = body.typing_indicator;
    if (typing !== undefined && !(isRecord(typing) && typing.type === 'text')) {
      return invalidParameter('typing_indicator.type must be "text"');
    }
    return [200, { success: true }];
  }

  private send(n: FakeNumber, body: Record<string, unknown>): Sent | GraphReply {
    if (body.messaging_product !== 'whatsapp') {
      return graphError(400, 100, '(#100) The parameter messaging_product is required.');
    }
    const type = body.type ?? 'text';
    if (typeof type !== 'string' || !MESSAGE_TYPES.has(type)) {
      return graphError(400, 131051, '(#131051) Unsupported message type');
    }

    // `to` wins when both are given, as on Meta.
    let customer: Customer | undefined;
    let viaBsuid = false;
    if (typeof body.to === 'string' && body.to) {
      const waId = body.to.replace(/^\+/, '');
      if (!WA_ID.test(waId)) return invalidParameter('to must be a phone number');
      customer = this.customer(n, waId);
    } else if (typeof body.recipient === 'string' && body.recipient) {
      if (!BSUID.test(body.recipient)) return invalidParameter('recipient must be a BSUID');
      customer = [...n.customers.values()].find((c) => c.bsuid === body.recipient);
      viaBsuid = true;
    } else {
      return graphError(400, 100, '(#100) The parameter to is required.');
    }

    if (type === 'text') {
      const text = isRecord(body.text) ? body.text.body : undefined;
      if (typeof text !== 'string' || !text.trim()) {
        return graphError(400, 100, "(#100) The parameter text['body'] is required.");
      }
      if (text.length > 4096) {
        return graphError(
          400,
          100,
          "(#100) Param text['body'] must be at most 4096 characters long.",
        );
      }
    }
    if (body.context !== undefined) {
      if (!isRecord(body.context) || typeof body.context.message_id !== 'string') {
        return invalidParameter('context.message_id must be a wamid');
      }
    }
    if (type === 'template') {
      const problem = this.templateProblem(n, body.template);
      if (problem) return problem;
    }
    // Free-form messages only within 24 h of the customer's last message (EC-H01).
    const template = type === 'template';
    if (!template && (!customer || Date.now() - customer.lastInboundAt > WINDOW_MS)) {
      return graphError(400, 131047, '(#131047) Re-engagement message', {
        details:
          'Message failed to send because more than 24 hours have passed since the customer last replied to this number.',
      });
    }
    return { wamid: `wamid.${randomBytes(30).toString('base64')}`, customer, viaBsuid, template };
  }

  /** What Meta would say about a template message, or nothing when it would send it. */
  private templateProblem(n: FakeNumber, template: unknown): GraphReply | undefined {
    if (!isRecord(template)) {
      return graphError(400, 100, "(#100) The parameter template['name'] is required.");
    }
    const { name, language, components } = template;
    if (typeof name !== 'string' || !TEMPLATE_NAME.test(name)) {
      return invalidParameter('template.name must be lowercase letters, digits and underscores');
    }
    const code = isRecord(language) ? language.code : undefined;
    if (typeof code !== 'string' || !TEMPLATE_LANGUAGE.test(code)) {
      return graphError(400, 100, "(#100) The parameter template['language']['code'] is required.");
    }
    if (components !== undefined && !Array.isArray(components)) {
      return invalidParameter('template.components must be an array');
    }
    const body = ((components ?? []) as unknown[]).find((c) => isRecord(c) && c.type === 'body') as
      Record<string, unknown> | undefined;
    const parameters = body?.parameters ?? [];
    if (!Array.isArray(parameters)) return invalidParameter('parameters must be an array');
    for (const parameter of parameters as unknown[]) {
      if (!isRecord(parameter) || parameter.type !== 'text' || typeof parameter.text !== 'string') {
        return invalidParameter('a body parameter is {"type": "text", "text": "…"}');
      }
      if (!parameter.text.trim()) return invalidParameter('Param text cannot be empty');
      if (/[\n\r\t]| {5}/.test(parameter.text)) return invalidParameter(ONE_LINE);
    }
    if (n.templates.size === 0) return undefined;
    const expected = n.templates.get(`${name}:${code}`);
    if (expected === undefined) {
      return graphError(400, 132001, '(#132001) Template name does not exist in the translation', {
        details: `template name (${name}) does not exist in ${code}`,
      });
    }
    if (expected !== parameters.length) {
      return graphError(
        400,
        132000,
        '(#132000) Number of parameters does not match the expected number of params',
        {
          details: `body: number of localizable_params (${parameters.length}) does not match the expected number of params (${expected})`,
        },
      );
    }
    return undefined;
  }

  // ---- Webhooks ----

  private customer(n: FakeNumber, waId: string): Customer {
    let customer = n.customers.get(waId);
    if (!customer) {
      const country = waId.startsWith('91') ? 'IN' : waId.startsWith('1') ? 'US' : 'ZZ';
      customer = {
        waId,
        // Scoped to the business, like Meta's: the same person gets another one elsewhere.
        bsuid: `${country}.${hashDigits(`bsuid:${n.wabaId}:${waId}`, 19)}`,
        phoneHidden: false,
        lastInboundAt: 0,
      };
      n.customers.set(waId, customer);
    }
    return customer;
  }

  private contactBlock(customer: Customer, withUsername: boolean): Record<string, unknown> {
    return {
      profile: {
        name: customer.name ?? 'Test Customer',
        ...(withUsername && customer.username ? { username: customer.username } : {}),
      },
      ...(customer.phoneHidden ? {} : { wa_id: customer.waId }),
      user_id: customer.bsuid,
    };
  }

  private envelope(n: FakeNumber, value: Record<string, unknown>) {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: n.wabaId,
          changes: [
            {
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: n.displayPhone, phone_number_id: n.id },
                ...value,
              },
              field: 'messages',
            },
          ],
        },
      ],
    };
  }

  private message(
    n: FakeNumber,
    customer: Customer,
    input: WhatsAppInboundInput,
    id: string,
    seconds: number,
  ): Record<string, unknown> {
    const type = typeof input.type === 'string' && input.type ? input.type : 'text';
    const message: Record<string, unknown> = {
      ...(customer.phoneHidden ? {} : { from: customer.waId }),
      from_user_id: customer.bsuid,
      id,
      timestamp: String(seconds),
      type,
    };
    if (isRecord(input.context)) message.context = input.context;
    else if (typeof input.replyTo === 'string') {
      message.context = { from: n.displayPhone, id: input.replyTo };
    } else if (input.forwarded === true) message.context = { forwarded: true };

    const given = input[type];
    if (isRecord(given) || Array.isArray(given)) {
      message[type] = given;
    } else if (type === 'text') {
      if (typeof input.text !== 'string' || !input.text) {
        throw new FakeWhatsAppInputError('text is required for a text message');
      }
      message.text = { body: input.text };
    } else if (MEDIA_MIME[type]) {
      const mediaId = digits(16);
      // The file itself, for the inbox to fetch: given by the test, or a stand-in.
      this.media.set(mediaId, {
        body:
          typeof input.content_base64 === 'string'
            ? Buffer.from(input.content_base64, 'base64')
            : Buffer.from(`fake ${type} ${mediaId}`),
        mimeType: MEDIA_MIME[type],
      });
      message[type] = {
        ...(typeof input.caption === 'string' ? { caption: input.caption } : {}),
        ...(type === 'document' && typeof input.filename === 'string'
          ? { filename: input.filename }
          : {}),
        mime_type: MEDIA_MIME[type],
        sha256: randomBytes(32).toString('base64'),
        id: mediaId,
        url: `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${mediaId}`,
        ...(type === 'audio' ? { voice: input.voice !== false } : {}),
        ...(type === 'sticker' ? { animated: false } : {}),
      };
    } else if (type !== 'unsupported') {
      throw new FakeWhatsAppInputError(`give the "${type}" object for a ${type} message`);
    }
    if (type === 'unsupported') {
      message.unsupported ??= { type: 'unknown' };
      message.errors = [
        {
          code: 131051,
          title: 'Message type unknown',
          message: 'Message type unknown',
          error_data: { details: 'Message type is currently not supported.' },
        },
      ];
    }
    return message;
  }

  /** sent → delivered → read a few ms apart, or a single `failed` for an injected async error. */
  private sendReceipts(n: FakeNumber, sent: Sent): void {
    const epoch = this.epoch;
    const steps = sent.failure ? (['failed'] as const) : (['sent', 'delivered', 'read'] as const);
    void this.track(
      (async () => {
        for (const status of steps) {
          await sleep(STATUS_STEP_MS);
          if (epoch !== this.epoch || !n.statusesEnabled) return;
          await this.deliver(n, metaJson(this.statusPayload(n, sent, status)), epoch);
        }
      })(),
    );
  }

  private statusPayload(
    n: FakeNumber,
    sent: Sent,
    status: 'sent' | 'delivered' | 'read' | 'failed',
  ) {
    const { customer, viaBsuid } = sent;
    const phoneShown = customer !== undefined && !(viaBsuid && customer.phoneHidden);
    const entry: Record<string, unknown> = {
      id: sent.wamid,
      status,
      timestamp: String(nowSeconds()),
      ...(phoneShown ? { recipient_id: customer.waId } : {}),
      // A failed message sent to a phone number carries no BSUID.
      ...(customer && (status !== 'failed' || viaBsuid)
        ? { recipient_user_id: customer.bsuid }
        : {}),
    };
    if (status === 'delivered') {
      // Pricing comes with just one of the receipts; here `delivered`, as in Meta's v24.0 example.
      const free = !sent.template && ++n.serviceDeliveries <= FREE_TIER;
      entry.pricing = {
        billable: !free,
        pricing_model: 'PMP',
        category: sent.template ? 'utility' : 'service',
        type: free ? 'free_customer_service' : 'regular',
        ...(free ? { subtype: 'free_tier' } : {}),
      };
    }
    if (status === 'failed' && sent.failure) {
      const { code, message, details } = sent.failure;
      const title = message ?? `(#${code}) Injected failure`;
      entry.errors = [
        {
          code,
          title,
          message: title,
          ...(details !== undefined ? { error_data: { details } } : {}),
          href: ERROR_CODES_URL,
        },
      ];
    }
    return this.envelope(n, {
      // Failed receipts carry no contacts block.
      ...(customer && status !== 'failed'
        ? { contacts: [this.contactBlock(customer, status !== 'sent')] }
        : {}),
      statuses: [entry],
    });
  }

  /** POSTs a signed webhook, retrying a few times on anything but a 2xx, like Meta. */
  private deliver(
    n: FakeNumber,
    body: string,
    epoch = this.epoch,
  ): Promise<Omit<WhatsAppDeliveryResult, 'id' | 'payload'>> {
    return this.track(
      (async () => {
        const target = n.webhook;
        if (!target) return { delivered: false, attempts: 0, error: 'no webhook registered' };
        const signature = createHmac('sha256', target.appSecret).update(body).digest('hex');
        let attempts = 0;
        let error = '';
        while (attempts <= RETRY_DELAYS_MS.length && epoch === this.epoch) {
          attempts += 1;
          try {
            const response = await fetch(target.url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-hub-signature-256': `sha256=${signature}`,
              },
              body,
              signal: AbortSignal.timeout(5_000),
            });
            await response.arrayBuffer().catch(() => undefined);
            if (response.ok) return { delivered: true, attempts };
            error = `webhook answered HTTP ${response.status}`;
          } catch {
            error = 'webhook unreachable';
          }
          n.lastDeliveryError = error;
          const delay = RETRY_DELAYS_MS[attempts - 1];
          if (delay !== undefined) await sleep(delay);
        }
        this.logger?.debug(
          { phone_number_id: n.id, attempts, error },
          'fake WhatsApp: undelivered',
        );
        return { delivered: false, attempts, error };
      })(),
    );
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work)).catch(() => undefined);
    return work;
  }
}

// ---- HTTP ----

const field = (body: Record<string, unknown>, name: string) =>
  typeof body[name] === 'string' ? body[name] : undefined;

function phoneNumberIdOf(req: Request, res: Response): string | undefined {
  const id = String(req.params.phoneNumberId);
  if (PHONE_NUMBER_ID.test(id)) return id;
  res.status(400).json({ error: 'bad phone number id' });
  return undefined;
}

export function whatsAppFakeRouter(fake: FakeWhatsApp): Router {
  const router = Router();
  const json = express.json({ limit: '1mb' });
  const bodyOf = (req: Request): Record<string, unknown> => (isRecord(req.body) ? req.body : {});

  const graph = (req: Request, res: Response) => {
    const phoneNumberId = String(req.params.phoneNumberId);
    // GET /{media-id}: where to download a file a customer sent (D-105).
    const media = req.method === 'GET' ? fake.media.get(phoneNumberId) : undefined;
    if (media) {
      if (!BEARER.test(req.get('authorization') ?? '')) {
        const [status, body] = graphError(401, 190, 'Invalid OAuth access token');
        res.status(status).json(body);
        return;
      }
      res.json({
        messaging_product: 'whatsapp',
        url: `${req.protocol}://${req.get('host')}/graph/_media/${phoneNumberId}`,
        mime_type: media.mimeType,
        file_size: media.body.length,
        id: phoneNumberId,
      });
      return;
    }
    if (!PHONE_NUMBER_ID.test(phoneNumberId)) {
      const [status, body] = graphError(
        400,
        100,
        `Unsupported request. Object with ID '${phoneNumberId.slice(0, 40)}' does not exist`,
        { subcode: 33 },
      );
      res.status(status).json(body);
      return;
    }
    const [status, body] = fake.handleGraph({
      verb: req.method === 'GET' ? 'GET' : 'POST',
      version: String(req.params.version),
      phoneNumberId,
      authorization: req.get('authorization'),
      query: req.query,
      body: req.body,
    });
    res.status(status).json(body);
  };
  // The download itself, with the same bearer token (before the route that would take it).
  router.get('/graph/_media/:mediaId', (req, res) => {
    const media = fake.media.get(String(req.params.mediaId));
    if (!BEARER.test(req.get('authorization') ?? '') || !media) {
      res.status(404).end();
      return;
    }
    res.type(media.mimeType).send(media.body);
  });
  router.get('/graph/:version/:phoneNumberId', graph);
  router.post('/graph/:version/:phoneNumberId/messages', json, graph);

  // ---- Control API: play the customer, see what was sent, inject failures ----

  router.post('/_control/whatsapp/reset', (_req, res) => {
    fake.reset();
    res.status(204).end();
  });

  router.post('/_control/whatsapp/:phoneNumberId/webhook', json, async (req, res) => {
    const id = phoneNumberIdOf(req, res);
    if (id === undefined) return;
    const body = bodyOf(req);
    const result = await fake.registerWebhook(
      id,
      {
        url: field(body, 'url') ?? '',
        appSecret: field(body, 'appSecret') ?? '',
        verifyToken: field(body, 'verifyToken') ?? '',
      },
      { skipVerification: (body as { skipVerification?: unknown }).skipVerification === true },
    );
    res.status(result.verified ? 201 : 400).json(result);
  });

  router.get('/_control/whatsapp/:phoneNumberId/webhook', (req, res) => {
    const id = phoneNumberIdOf(req, res);
    if (id !== undefined) res.json(fake.webhookState(id));
  });

  router.post('/_control/whatsapp/:phoneNumberId/inbound', json, async (req, res) => {
    const id = phoneNumberIdOf(req, res);
    if (id === undefined) return;
    const input = bodyOf(req) as WhatsAppInboundInput;
    res.status(201).json(await fake.injectInbound(id, input));
  });

  // Approves a template (Meta: WhatsApp Manager's review): { name, language, bodyParameters }.
  router.post('/_control/whatsapp/:phoneNumberId/templates', json, (req, res) => {
    const id = phoneNumberIdOf(req, res);
    if (id === undefined) return;
    const body = bodyOf(req);
    fake.approveTemplate(id, {
      name: field(body, 'name') ?? '',
      language: field(body, 'language') ?? '',
      bodyParameters: typeof body.bodyParameters === 'number' ? body.bodyParameters : -1,
    });
    res.status(204).end();
  });

  router.post('/_control/whatsapp/:phoneNumberId/statuses', json, (req, res) => {
    const id = phoneNumberIdOf(req, res);
    if (id === undefined) return;
    const enabled = bodyOf(req).enabled;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be true or false' });
      return;
    }
    fake.setStatuses(id, enabled);
    res.status(204).end();
  });

  router.post('/_control/whatsapp/:phoneNumberId/failures', json, (req, res) => {
    const id = phoneNumberIdOf(req, res);
    if (id === undefined) return;
    const body = bodyOf(req);
    const method = field(body, 'method');
    if (method !== 'sendMessage' && method !== 'markRead' && method !== 'getPhoneNumber') {
      res.status(400).json({ error: 'method must be sendMessage, markRead or getPhoneNumber' });
      return;
    }
    if (typeof body.code !== 'number' || typeof body.httpStatus !== 'number') {
      res.status(400).json({ error: 'code and httpStatus must be numbers' });
      return;
    }
    fake.injectFailure(id, {
      method,
      httpStatus: body.httpStatus,
      code: body.code,
      subcode: typeof body.subcode === 'number' ? body.subcode : undefined,
      message: field(body, 'message'),
      details: field(body, 'details'),
      asStatus: body.asStatus === true,
      times: typeof body.times === 'number' ? body.times : 1,
    });
    res.status(204).end();
  });

  router.get('/_control/whatsapp/:phoneNumberId/calls', (req, res) => {
    const id = phoneNumberIdOf(req, res);
    if (id === undefined) return;
    const method = typeof req.query.method === 'string' ? req.query.method : undefined;
    res.json(fake.calls(id, method));
  });

  // Bad JSON or bad control input on our routes: a 400 in the right shape, not an HTML page.
  router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof FakeWhatsAppInputError) {
      res.status(400).json({ error: err.message });
      return;
    }
    if ((err as { type?: unknown }).type === 'entity.parse.failed') {
      if (req.path.startsWith('/graph/')) {
        const [status, body] = graphError(400, 100, '(#100) Invalid JSON in the request body');
        res.status(status).json(body);
      } else {
        res.status(400).json({ error: 'invalid JSON' });
      }
      return;
    }
    next(err);
  });

  return router;
}
