import { LlmError } from './errors.js';
import type { EmbedRequest, EmbedResult, LlmProvider, LlmRequest, LlmResult } from './types.js';

export interface BreakerOptions {
  /** Failures within `windowMs` that open the circuit (ARCHITECTURE §4.8: 5 in a minute). */
  failureThreshold?: number;
  windowMs?: number;
  /** How long to stop calling before one trial call (30 s). */
  openMs?: number;
  now?: () => number;
}

/**
 * Stops hammering a provider that is down: after repeated outages, calls fail fast for a while
 * (callers send the fallback message at once), then a single trial call decides whether to
 * close the circuit again. Only outages count — a bad request isn't the provider being down.
 * Per process, which is enough to protect each worker.
 */
export function withCircuitBreaker(
  provider: LlmProvider,
  options: BreakerOptions = {},
): LlmProvider {
  const threshold = options.failureThreshold ?? 5;
  const windowMs = options.windowMs ?? 60_000;
  const openMs = options.openMs ?? 30_000;
  const now = options.now ?? Date.now;
  let failures: number[] = [];
  let openUntil = 0;
  let trialRunning = false;

  /** One breaker for every kind of call: an outage is an outage, chat or embeddings. */
  async function guarded<T>(call: () => Promise<T>): Promise<T> {
    const t = now();
    const open = t < openUntil;
    const halfOpen = openUntil > 0 && !open;
    if (open || (halfOpen && trialRunning)) {
      throw new LlmError('circuit_open', 'the LLM provider is failing; not calling it for now');
    }
    if (halfOpen) trialRunning = true;
    try {
      const result = await call();
      failures = [];
      openUntil = 0;
      return result;
    } catch (err) {
      const outage = err instanceof LlmError && err.retryable;
      if (outage) {
        const at = now();
        failures = [...failures.filter((f) => at - f < windowMs), at];
        if (halfOpen || failures.length >= threshold) openUntil = at + openMs;
      }
      throw err;
    } finally {
      if (halfOpen) trialRunning = false;
    }
  }

  return {
    name: provider.name,
    complete: (request: LlmRequest): Promise<LlmResult> =>
      guarded(() => provider.complete(request)),
    embed: (request: EmbedRequest): Promise<EmbedResult> => guarded(() => provider.embed(request)),
    embeddingModelId: (model: string) => provider.embeddingModelId(model),
  };
}
