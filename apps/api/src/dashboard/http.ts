import {
  AccountError,
  BillingError,
  BOOKING_ERROR_STATUS,
  BookingError,
  BotError,
  InboxError,
  MediaError,
  PAYMENT_ACCOUNT_ERROR_STATUS,
  PaymentAccountError,
  RazorpayError,
  SourceError,
  TelegramConnectError,
  webChat,
  WhatsAppConnectError,
} from '@replyo/core';
import { PasswordRuleError } from '@replyo/auth';
import type { ErrorRequestHandler, Request } from 'express';

/**
 * Errors the dashboard shows people: a stable code for the browser, and a message written for
 * a person. Anything else is a bug and becomes the app's generic 500 (details only in the
 * masked logs).
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
    /**
     * A few more facts for the page (the bot check's site key; the bookings in the way of a
     * block). Never anything secret.
     */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

const NOT_FOUND = new Set(['not_found', 'unknown_bot', 'bot_not_found']);

/** The status for each kind of "no" the core can give. */
function statusOf(code: string): number {
  if (NOT_FOUND.has(code)) return 404;
  if (code === 'forbidden') return 403;
  if (
    [
      'handle_taken',
      'handle_locked',
      'already_member',
      'already_connected',
      'last_owner',
      // The inbox: someone else has the chat, or the chat can't take a reply now.
      'claimed_by_other',
      'blocked',
      'window_closed',
      'channel_off',
      'not_with_team',
      'not_failed',
      // Suspended or waiting to be deleted (D-108).
      'account_paused',
      // Saved replies: a shortcut in use, or the list full.
      'shortcut_taken',
      'too_many',
      // AI drafts: the bot's budget is used up, nothing to answer, or no draft came back.
      'over_budget',
      'nothing_to_answer',
      'no_draft',
    ].includes(code)
  ) {
    return 409;
  }
  if (code === 'meta_unreachable' || code === 'telegram_setup_failed' || code === 'unavailable') {
    return 502;
  }
  if (code === 'ai_unavailable') return 503;
  if (code === 'too_big') return 413;
  return 400;
}

export const dashboardErrors: ErrorRequestHandler = (err: unknown, _req, res, next) => {
  if (res.headersSent) return next(err);
  let mapped: HttpError | undefined;
  if (err instanceof HttpError) mapped = err;
  else if (
    err instanceof BotError ||
    err instanceof SourceError ||
    err instanceof AccountError ||
    err instanceof TelegramConnectError ||
    err instanceof WhatsAppConnectError ||
    err instanceof webChat.WebChatError ||
    err instanceof InboxError ||
    err instanceof MediaError
  ) {
    mapped = new HttpError(statusOf(err.code), err.code, err.message);
  } else if (err instanceof BookingError) {
    // Bookings (docs/BOOKINGS.md §7): has_bookings carries the bookings in the way.
    mapped = new HttpError(
      BOOKING_ERROR_STATUS[err.code],
      err.code,
      err.message,
      undefined,
      err.bookings ? { bookings: err.bookings } : undefined,
    );
  } else if (err instanceof PaymentAccountError) {
    // The business's own Razorpay for advances (docs/BOOKINGS.md §14): live_keys and
    // keys_rejected are 422, payments_pending 409.
    mapped = new HttpError(PAYMENT_ACCOUNT_ERROR_STATUS[err.code], err.code, err.message);
  } else if (err instanceof BillingError) {
    // Plans and billing (D-110, D-111): 402 is "pay for more".
    const status = {
      plan_limit: 402,
      no_such_plan: 404,
      billing_off: 503,
      already_subscribed: 409,
      no_subscription: 409,
      razorpay_failed: 502,
    }[err.code];
    mapped = new HttpError(status, err.code, err.message);
  } else if (err instanceof RazorpayError) {
    mapped = new HttpError(
      502,
      'razorpay_failed',
      "Razorpay couldn't be reached, or said no. Try again in a minute.",
    );
  } else if (err instanceof PasswordRuleError) {
    mapped = new HttpError(400, 'weak_password', err.message);
  } else {
    // Body parsers: a malformed or oversized body. Never echo it (it may hold a token).
    const type = (err as { type?: unknown }).type;
    if (type === 'entity.parse.failed') {
      mapped = new HttpError(400, 'invalid_json', 'The request body is not valid JSON.');
    } else if (type === 'entity.too.large') {
      mapped = new HttpError(413, 'too_large', 'That is too big.');
    }
  }
  if (!mapped) return next(err);
  if (mapped.retryAfterSeconds) res.setHeader('retry-after', String(mapped.retryAfterSeconds));
  if (mapped.status >= 500) res.locals.log?.warn({ code: mapped.code }, 'dashboard request failed');
  res.status(mapped.status).json({
    ...(mapped.extra ?? {}),
    error: mapped.code,
    message: mapped.message,
    request_id: res.locals.requestId,
  });
};

export const notFound = (what = 'That') =>
  new HttpError(404, 'not_found', `${what} was not found.`);

/** Express request headers as Web Headers, for the sign-in library. */
export function webHeaders(req: Request): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else headers.set(key, value);
  }
  return headers;
}

/** A string from a query parameter (Express gives arrays for repeated keys). */
export function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
