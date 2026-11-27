import { ReplyoError, type ReplyoErrorCode } from './errors.js';

const KNOWN: readonly ReplyoErrorCode[] = [
  'invalid_request',
  'unauthorized',
  'session_expired',
  'origin_not_allowed',
  'secret_key_in_browser',
  'wrong_key_type',
  'web_chat_off',
  'bot_check_required',
  'bot_check_failed',
  'bot_unavailable',
  'not_found',
  'rate_limited',
];

export interface HttpOptions {
  apiUrl: string;
  fetch: typeof globalThis.fetch;
}

/**
 * One call to the chat API. Tokens travel in the Authorization header and cookies are never
 * sent (`credentials: 'omit'`), so this works across origins without any special setup.
 */
export async function callApi<T>(
  http: HttpOptions,
  method: 'GET' | 'POST',
  path: string,
  options: { token?: string; body?: unknown } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await http.fetch(`${http.apiUrl}${path}`, {
      method,
      credentials: 'omit',
      headers: {
        accept: 'application/json',
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    throw new ReplyoError('network', 'Could not reach the chat service.');
  }
  if (response.ok) return (await response.json()) as T;
  throw await errorFrom(response);
}

/** A failed response → a ReplyoError with the server's code and message. */
export async function errorFrom(response: Response): Promise<ReplyoError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    // not JSON (a proxy's error page)
  }
  const retryAfter = Number(response.headers.get('retry-after'));
  const retryAfterMs =
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined;
  const raw = typeof body.error === 'string' ? body.error : undefined;
  const code: ReplyoErrorCode =
    raw && (KNOWN as readonly string[]).includes(raw)
      ? (raw as ReplyoErrorCode)
      : response.status >= 500
        ? 'server_error'
        : response.status === 429
          ? 'rate_limited'
          : 'unknown';
  const message =
    typeof body.message === 'string' ? body.message : `Request failed (${response.status}).`;
  return new ReplyoError(code, message, response.status, retryAfterMs, body);
}
