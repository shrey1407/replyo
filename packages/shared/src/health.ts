import { withTimeout } from './timeout.js';

/** One dependency the process needs before it can take traffic or jobs. */
export interface ReadinessCheck {
  name: string;
  /** Resolves when healthy; throws (or times out) otherwise. */
  check: () => Promise<void>;
}

export interface ReadinessResult {
  ready: boolean;
  checks: Record<string, 'ok' | 'fail'>;
  failures: { name: string; error: unknown }[];
}

/** Ready when Redis answers PING. Typed structurally, so this package needs no Redis client. */
export function redisReadinessCheck(client: { ping(): Promise<string> }): ReadinessCheck {
  return {
    name: 'redis',
    check: async () => {
      const reply = await client.ping();
      if (reply !== 'PONG') throw new Error('unexpected reply to PING');
    },
  };
}

/** Runs all checks in parallel, each with its own time limit. */
export async function runReadinessChecks(
  checks: readonly ReadinessCheck[],
  timeoutMs = 1_000,
): Promise<ReadinessResult> {
  const settled = await Promise.allSettled(
    checks.map((c) => withTimeout(c.check(), timeoutMs, `readiness check "${c.name}"`)),
  );
  const result: ReadinessResult = { ready: true, checks: {}, failures: [] };
  settled.forEach((outcome, i) => {
    const name = checks[i]!.name;
    if (outcome.status === 'fulfilled') {
      result.checks[name] = 'ok';
    } else {
      result.ready = false;
      result.checks[name] = 'fail';
      result.failures.push({ name, error: outcome.reason });
    }
  });
  return result;
}
