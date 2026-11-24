import type { SendErrorClass } from '../index.js';

/**
 * Delivering to a web chat means publishing a live event (the reply itself is already saved).
 * What can go wrong is ours: the live-event store is down or slow. The other kinds exist so the
 * web classifies failures like every other channel (the shared contract tests).
 */
export type WebDeliveryErrorKind =
  'unavailable' | 'timeout' | 'rate_limited' | 'channel_off' | 'invalid';

export class WebDeliveryError extends Error {
  constructor(
    readonly kind: WebDeliveryErrorKind,
    readonly retryAfterSeconds?: number,
  ) {
    super(`web delivery failed: ${kind}`);
    this.name = 'WebDeliveryError';
  }
}

/** Retry or give up? (ARCHITECTURE §4.5), for the web. */
export function classifyWebError(err: unknown): SendErrorClass {
  if (!(err instanceof WebDeliveryError)) return { action: 'retry' };
  switch (err.kind) {
    case 'unavailable':
    case 'timeout':
      return { action: 'retry' };
    case 'rate_limited':
      return { action: 'retry_after', seconds: err.retryAfterSeconds ?? 5 };
    case 'channel_off':
      return { action: 'pause_channel', reason: 'web_chat_off' };
    case 'invalid':
      return { action: 'give_up', reason: 'invalid_message' };
  }
}
