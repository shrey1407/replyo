import type { SendErrorClass } from '../index.js';
import { TelegramApiError, TelegramNetworkError } from './client.js';

/**
 * Retry or give up? (ARCHITECTURE §4.5). Matched on the error code first, then on the
 * description — Telegram's descriptions aren't a formal API, so each one is pinned by a test.
 */
export function classifyTelegramError(err: unknown): SendErrorClass {
  if (err instanceof TelegramNetworkError) return { action: 'retry' };
  if (!(err instanceof TelegramApiError)) return { action: 'retry' };

  const description = err.description.toLowerCase();
  const code = err.errorCode;
  if (code === 429) return { action: 'retry_after', seconds: err.retryAfter ?? 5 };
  if (code >= 500) return { action: 'retry' };
  if (code === 401 || code === 404) return { action: 'pause_channel', reason: 'token_rejected' };
  if (code === 403) {
    if (description.includes('blocked by the user'))
      return { action: 'give_up', reason: 'blocked' };
    if (description.includes('deactivated')) return { action: 'give_up', reason: 'deactivated' };
    return { action: 'give_up', reason: 'forbidden' };
  }
  if (code === 400) {
    if (description.includes("can't parse entities")) {
      return { action: 'give_up', reason: 'bad_formatting' };
    }
    if (description.includes('message is too long'))
      return { action: 'give_up', reason: 'too_long' };
    if (description.includes('chat not found'))
      return { action: 'give_up', reason: 'chat_not_found' };
    return { action: 'give_up', reason: 'bad_request' };
  }
  if (code === 409) return { action: 'give_up', reason: 'conflict' };
  return { action: 'retry' };
}
