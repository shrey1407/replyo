import type { Request, RequestHandler, Response } from 'express';

/** Small HTTP helpers shared by the chat API's routes. */

export type ChatErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'session_expired'
  | 'origin_not_allowed'
  | 'secret_key_in_browser'
  | 'wrong_key_type'
  | 'web_chat_off'
  // A paused or draft bot, or one of a suspended or closing account (EC-Q07, D-108).
  | 'bot_unavailable'
  | 'bot_check_required'
  | 'bot_check_failed'
  | 'not_found'
  | 'rate_limited'
  // This server is shutting down: connect again (to another one).
  | 'unavailable';

/** Every chat API error: a stable code for programs, a sentence for people. */
export function fail(
  res: Response,
  status: number,
  error: ChatErrorCode,
  message: string,
  extra: Record<string, unknown> = {},
): void {
  res.status(status).json({ error, message, ...extra });
}

/** `Authorization: Bearer <token>`: a key (pk_, sk_) or a session (ses_). */
export function bearer(req: Request): string | undefined {
  const match = /^Bearer\s+([A-Za-z0-9_.-]{8,512})$/.exec(req.get('authorization') ?? '');
  return match?.[1];
}

/**
 * The visitor's IP address, for the abuse limits. Behind `hops` proxies we run (the load
 * balancer, a CDN), each one appended the address it saw to X-Forwarded-For, so the visitor is
 * that many entries back from the end; anything further left was written by the visitor and
 * isn't trusted. With no proxy, it's the connection's own address. (The same rule as Express's
 * "trust proxy" with a hop count, kept here so the web chat doesn't change the whole app.)
 */
export function clientIp(req: Request, hops: number): string {
  const socket = req.socket.remoteAddress ?? 'unknown';
  if (hops <= 0) return socket;
  const forwarded = (req.get('x-forwarded-for') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const chain = [socket, ...forwarded.reverse()];
  return chain[Math.min(hops, chain.length - 1)]!;
}

/** The browser's Origin header, if any. Apps and servers send none. */
export const originOf = (req: Request): string | undefined => req.get('origin') ?? undefined;

/**
 * CORS for the chat API. Developers' sites call it from their own origins, so any origin may
 * ask; whether it may *use* a key or a session is decided per route (D-061). No cookies are
 * involved anywhere — tokens travel in headers — so credentials are never allowed.
 */
export const chatCors: RequestHandler = (req, res, next) => {
  const origin = originOf(req);
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Request-Id');
    res.vary('Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Last-Event-ID');
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
    return;
  }
  next();
};

export function tooMany(res: Response, retryAfterMs: number): void {
  res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
  fail(res, 429, 'rate_limited', 'Too many requests. Please wait a moment.');
}
