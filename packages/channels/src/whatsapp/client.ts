import { readLimited } from '../read-limited.js';
import { BSUID_PATTERN } from './parse.js';

/**
 * A small WhatsApp Cloud API client: the three Graph calls Replyo makes (D-035's reasoning
 * applies: we own the send loop, the retries and the token handling).
 *
 * The access token travels only in the Authorization header. Errors carry the operation, the
 * HTTP status and Meta's error fields — never the token and never a URL.
 * Requests and responses checked 24 Nov 2026:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/text-messages
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/contextual-replies
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/phone-numbers
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes
 * Template messages checked 6 Dec 2026 (positional parameters, the default):
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview
 */

export interface WhatsAppClientOptions {
  /** https://graph.facebook.com, or the fake Graph API (`<mock-channels>/graph`). */
  baseUrl: string;
  /** The pinned Graph API version, e.g. "v27.0" (EC-H08). */
  apiVersion: string;
  phoneNumberId: string;
  accessToken: string;
  timeoutMs?: number;
}

export interface SendTextParams {
  /** The customer's wa_id (phone number) or, for customers Meta knows only by it, their BSUID. */
  to: string;
  /** At most 4,096 characters: split first (format.ts). */
  text: string;
  /** Shows our reply quoting this message (a wamid). */
  replyToMessageId?: string;
}

export interface SendTemplateParams {
  /** As for sendText: a wa_id or a BSUID. */
  to: string;
  /** The template's name in WhatsApp Manager: lowercase letters, digits and underscores. */
  name: string;
  /** The language it was approved in: "en", "en_US", "hi". */
  language: string;
  /**
   * The body's {{1}}, {{2}}… in order. Meta refuses an empty one, or one with a line break, a
   * tab or more than four spaces in a row (#100): make them one line first (templateParameter).
   */
  bodyParameters: readonly string[];
}

export interface PhoneNumberInfo {
  id: string;
  displayPhoneNumber: string;
  verifiedName: string;
}

export interface WhatsAppApi {
  /** Resolves with the wamid that status webhooks will refer to. */
  sendText(params: SendTextParams): Promise<{ wamid: string }>;
  /**
   * An approved template: the only message WhatsApp allows more than 24 hours after the
   * customer last wrote. Resolves with the wamid, like sendText.
   */
  sendTemplate(params: SendTemplateParams): Promise<{ wamid: string }>;
  /** Blue ticks, plus "typing…" for up to 25 s or until we reply. Best effort (EC-H11). */
  markRead(params: { messageId: string; typing?: boolean }): Promise<void>;
  /** Checks the credentials while connecting a number. */
  getPhoneNumber(): Promise<PhoneNumberInfo>;
  /**
   * A file someone sent, by its media ID: looked up, then downloaded with our token — only from
   * Meta's own file host (or the configured base, for the fake). Over `maxBytes` is refused.
   */
  downloadMedia(mediaId: string, maxBytes: number): Promise<{ body: Buffer; mimeType?: string }>;
}

/** Meta answered with an error (or with something we couldn't read). */
export class WhatsAppApiError extends Error {
  constructor(
    readonly method: string,
    readonly httpStatus: number,
    /** Meta's error.code; undefined when the answer wasn't a Graph error at all. */
    readonly code: number | undefined,
    /** error_subcode: Meta stopped sending it in v16.0, but older errors may carry one. */
    readonly subcode: number | undefined,
    readonly apiMessage: string,
    /** error.error_data.details: Meta's explanation, often with the fix. */
    readonly details?: string,
    /** Quote this to Meta support. */
    readonly fbtraceId?: string,
  ) {
    super(`WhatsApp ${method} failed: HTTP ${httpStatus}, code ${code ?? 'none'}: ${apiMessage}`);
    this.name = 'WhatsAppApiError';
  }
}

/** Meta couldn't be reached, or didn't answer in time. Whether it acted is unknown (D-006). */
export class WhatsAppNetworkError extends Error {
  constructor(
    readonly method: string,
    readonly reason: string,
  ) {
    super(`WhatsApp ${method}: ${reason}`);
    this.name = 'WhatsAppNetworkError';
  }
}

interface GraphErrorBody {
  error?: {
    message?: unknown;
    code?: unknown;
    error_subcode?: unknown;
    error_data?: { details?: unknown };
    fbtrace_id?: unknown;
  };
}

const API_VERSION = /^v\d{1,3}\.\d{1,2}$/;
/** WhatsApp Manager's rules for a template's name, and the language codes it uses. */
export const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
export const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const PHONE_NUMBER_ID = /^\d{1,32}$/;
/** Meta's media IDs are digits: anything else could reach another Graph object with our token. */
const MEDIA_ID = /^\d{1,64}$/;

const asInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value)
    ? value
    : typeof value === 'string' && /^\d{1,9}$/.test(value)
      ? Number(value)
      : undefined;

export function createWhatsAppClient({
  baseUrl,
  apiVersion,
  phoneNumberId,
  accessToken,
  timeoutMs = 10_000,
}: WhatsAppClientOptions): WhatsAppApi {
  // Both go into the URL path: anything else could reach another Graph object with our token.
  if (!API_VERSION.test(apiVersion)) throw new Error(`invalid Graph API version: ${apiVersion}`);
  if (!PHONE_NUMBER_ID.test(phoneNumberId)) throw new Error('invalid WhatsApp phone number ID');
  if (!accessToken) throw new Error('missing WhatsApp access token');
  const base = baseUrl.replace(/\/+$/, '');
  const root = `${base}/${apiVersion}/${phoneNumberId}`;

  // Defence in depth: nothing Meta echoes back may carry the token into an error.
  const scrub = (text: string) => text.split(accessToken).join('[redacted]');

  async function call(
    method: string,
    request: {
      verb: 'GET' | 'POST';
      path: string;
      body?: Record<string, unknown>;
      /** A Graph object other than the phone number (a media ID): the path follows the version. */
      graphObject?: boolean;
    },
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let data: unknown;
    try {
      response = await fetch(
        (request.graphObject ? `${base}/${apiVersion}` : root) + request.path,
        {
          method: request.verb,
          headers: {
            authorization: `Bearer ${accessToken}`,
            ...(request.body ? { 'content-type': 'application/json' } : {}),
          },
          body: request.body ? JSON.stringify(request.body) : undefined,
          signal: timeout,
        },
      );
    } catch (err) {
      if (timeout.aborted) throw new WhatsAppNetworkError(method, 'timed out');
      const code = (err as { cause?: { code?: unknown } }).cause?.code;
      throw new WhatsAppNetworkError(method, typeof code === 'string' ? code : 'network error');
    }
    try {
      data = await response.json();
    } catch {
      if (timeout.aborted) throw new WhatsAppNetworkError(method, 'timed out');
      throw new WhatsAppApiError(
        method,
        response.status,
        undefined,
        undefined,
        'response was not JSON',
      );
    }

    const error = (data as GraphErrorBody | null)?.error;
    if (response.ok && !error && typeof data === 'object' && data !== null) {
      return { status: response.status, data: data as Record<string, unknown> };
    }
    const details = error?.error_data?.details;
    throw new WhatsAppApiError(
      method,
      response.status,
      asInt(error?.code),
      asInt(error?.error_subcode),
      typeof error?.message === 'string' ? scrub(error.message) : 'unknown error',
      typeof details === 'string' ? scrub(details) : undefined,
      typeof error?.fbtrace_id === 'string' ? error.fbtrace_id : undefined,
    );
  }

  /** A 2xx that lacks what we need: Meta probably acted, so this must not look retryable. */
  const unexpected = (method: string, status: number, what: string) =>
    new WhatsAppApiError(method, status, undefined, undefined, `response had no ${what}`);

  return {
    async sendText({ to, text, replyToMessageId }) {
      const { status, data } = await call('sendText', {
        verb: 'POST',
        path: '/messages',
        body: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          // Customers known only by BSUID are addressed with `recipient` (since July 2026).
          ...(BSUID_PATTERN.test(to) ? { recipient: to } : { to }),
          ...(replyToMessageId ? { context: { message_id: replyToMessageId } } : {}),
          type: 'text',
          text: { body: text, preview_url: false },
        },
      });
      const wamid = (data.messages as { id?: unknown }[] | undefined)?.[0]?.id;
      if (typeof wamid !== 'string' || !wamid) throw unexpected('sendText', status, 'message id');
      return { wamid };
    },

    async sendTemplate({ to, name, language, bodyParameters }) {
      // Checked before anything leaves: a wrong one would only come back as Meta's error.
      if (!TEMPLATE_NAME.test(name)) throw new Error('invalid WhatsApp template name');
      if (!TEMPLATE_LANGUAGE.test(language)) throw new Error('invalid WhatsApp template language');
      const { status, data } = await call('sendTemplate', {
        verb: 'POST',
        path: '/messages',
        body: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          ...(BSUID_PATTERN.test(to) ? { recipient: to } : { to }),
          type: 'template',
          template: {
            name,
            language: { code: language },
            ...(bodyParameters.length > 0
              ? {
                  components: [
                    {
                      type: 'body',
                      parameters: bodyParameters.map((text) => ({ type: 'text', text })),
                    },
                  ],
                }
              : {}),
          },
        },
      });
      const wamid = (data.messages as { id?: unknown }[] | undefined)?.[0]?.id;
      if (typeof wamid !== 'string' || !wamid) {
        throw unexpected('sendTemplate', status, 'message id');
      }
      return { wamid };
    },

    async markRead({ messageId, typing }) {
      const { status, data } = await call('markRead', {
        verb: 'POST',
        path: '/messages',
        body: {
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
          ...(typing ? { typing_indicator: { type: 'text' } } : {}),
        },
      });
      if (data.success !== true) throw unexpected('markRead', status, 'success flag');
    },

    async downloadMedia(mediaId, maxBytes) {
      if (!MEDIA_ID.test(mediaId)) throw new Error('invalid WhatsApp media ID');
      const { status, data } = await call('downloadMedia', {
        verb: 'GET',
        path: `/${mediaId}`,
        graphObject: true,
      });
      const url = typeof data.url === 'string' ? data.url : undefined;
      if (!url) throw unexpected('downloadMedia', status, 'url');
      if (typeof data.file_size === 'number' && data.file_size > maxBytes) {
        throw new WhatsAppApiError(
          'downloadMedia',
          413,
          undefined,
          undefined,
          'the file is too big',
        );
      }
      // Our token goes only to Meta's file host, or to the fake behind the configured base.
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        throw unexpected('downloadMedia', status, 'valid url');
      }
      const metaHost = target.protocol === 'https:' && /(^|\.)fbsbx\.com$/.test(target.hostname);
      if (!metaHost && target.origin !== new URL(base).origin) {
        throw new WhatsAppApiError(
          'downloadMedia',
          502,
          undefined,
          undefined,
          'unexpected file host',
        );
      }
      const timeout = AbortSignal.timeout(timeoutMs * 3);
      let response: Response;
      try {
        response = await fetch(target, {
          headers: { authorization: `Bearer ${accessToken}` },
          signal: timeout,
        });
      } catch {
        throw new WhatsAppNetworkError(
          'downloadMedia',
          timeout.aborted ? 'timed out' : 'network error',
        );
      }
      if (!response.ok) {
        throw new WhatsAppApiError(
          'downloadMedia',
          response.status,
          undefined,
          undefined,
          'the download failed',
        );
      }
      const body = await readLimited(
        response,
        maxBytes,
        (code) =>
          new WhatsAppApiError('downloadMedia', code, undefined, undefined, 'the file is too big'),
      );
      return {
        body,
        ...(typeof data.mime_type === 'string' ? { mimeType: data.mime_type } : {}),
      };
    },

    async getPhoneNumber() {
      const { status, data } = await call('getPhoneNumber', {
        verb: 'GET',
        path: '?fields=display_phone_number,verified_name',
      });
      const { id, display_phone_number: displayPhoneNumber, verified_name: verifiedName } = data;
      if (
        typeof id !== 'string' ||
        typeof displayPhoneNumber !== 'string' ||
        typeof verifiedName !== 'string'
      ) {
        throw unexpected('getPhoneNumber', status, 'phone number fields');
      }
      return { id, displayPhoneNumber, verifiedName };
    },
  };
}
