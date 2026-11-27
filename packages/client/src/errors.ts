/** Error codes from the chat API, plus `network` (no answer at all) and `unknown`. */
export type ReplyoErrorCode =
  | 'network'
  | 'invalid_request'
  | 'unauthorized'
  | 'session_expired'
  | 'origin_not_allowed'
  | 'secret_key_in_browser'
  | 'wrong_key_type'
  | 'web_chat_off'
  | 'bot_check_required'
  | 'bot_check_failed'
  /** The bot is paused (or a draft, or its account is closing): the chat isn't available now. */
  | 'bot_unavailable'
  | 'not_found'
  | 'rate_limited'
  | 'server_error'
  | 'unknown';

export class ReplyoError extends Error {
  constructor(
    readonly code: ReplyoErrorCode,
    message: string,
    readonly status?: number,
    /** How long the server asked us to wait (rate limits). */
    readonly retryAfterMs?: number,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'ReplyoError';
  }

  /** Worth trying again later: no connection, the server is busy or briefly down. */
  get retryable(): boolean {
    return this.code === 'network' || this.code === 'rate_limited' || this.code === 'server_error';
  }
}
