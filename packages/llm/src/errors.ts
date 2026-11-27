import type { LlmUsage } from './types.js';

/**
 * Every LLM failure, classified once so callers decide simply: retry, or fall back.
 * Messages never contain the API key, prompts or replies.
 */
export type LlmErrorKind =
  | 'timeout'
  | 'network'
  | 'rate_limited'
  | 'server'
  | 'circuit_open'
  | 'auth'
  | 'quota'
  | 'bad_request'
  | 'refused'
  | 'invalid_output';

const RETRYABLE = new Set<LlmErrorKind>([
  'timeout',
  'network',
  'rate_limited',
  'server',
  'circuit_open',
]);

export class LlmError extends Error {
  /**
   * What the provider billed, when it answered before the answer turned out unusable (cut off,
   * refused, not JSON): those tokens are paid for all the same, so they are recorded.
   */
  usage?: LlmUsage;
  /** The model that answered, alongside `usage`. */
  model?: string;

  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly httpStatus?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }

  /** Worth trying again later: the provider was down, slow or busy — not our request's fault. */
  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

export const isLlmError = (err: unknown): err is LlmError => err instanceof LlmError;
