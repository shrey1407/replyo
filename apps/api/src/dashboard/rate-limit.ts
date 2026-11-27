import { createHmac } from 'node:crypto';
import type { Redis } from 'ioredis';

/**
 * Rate limits in Redis, shared by every api instance (SECURITY.md §5). Keys are keyed hashes:
 * an email address or IP address never sits in Redis as itself (nothing personal in Redis,
 * ARCHITECTURE §3).
 */

export interface Limit {
  max: number;
  windowSeconds: number;
}

/** A password check claimed before it happens (EC-I08): go ahead, or why not. */
export type Attempt =
  { allowed: true; attempt: number } | { allowed: false; reason: 'locked' | 'bot_check' };

export interface RateLimiter {
  /** Counts one hit; `retryAfter` (seconds) when over the limit. */
  hit(bucket: string, subject: string, limit: Limit): Promise<{ ok: boolean; retryAfter: number }>;
  /**
   * Claims one password check BEFORE the password is checked, so a burst of guesses sent in
   * parallel can't all get through (EC-I08). Counted per guesser — an address from one IP, or
   * a signed-in person — so a stranger's wrong guesses lock out only the stranger. Five checks
   * an hour run freely; the fifth failure locks the guesser out for a minute; after a lock
   * ends, one more check is allowed, and the next lock doubles — 1, 2, 4 … up to 60 minutes.
   * A refused try counts for nothing and makes no lock longer.
   *
   * Every check also counts for the address itself, from anywhere. Once it has had five
   * failures this hour, `askBotCheck` refuses until a bot check has passed: guessing from many
   * IPs gets no further than from one, and nobody can lock the address's owner out.
   */
  beginAttempt(guesser: string, email: string, askBotCheck: boolean): Promise<Attempt>;
  /** The check failed: the fifth failure locks the guesser out. */
  failedAttempt(guesser: string, email: string, attempt: number): Promise<void>;
  /** The right password: the guesser starts over, and the address doesn't count it as a miss. */
  succeededAttempt(guesser: string, email: string): Promise<void>;
  /** A password reset: the address starts over, and so do these guessers. */
  forgetAttempts(email: string, guessers: readonly string[]): Promise<void>;
}

export const FREE_FAILURES = 5;
const WINDOW_SECONDS = 3_600;
const MAX_LOCK_SECONDS = 3_600;

/**
 * Claims a check in one step, so requests sent at once each see the others. Past the free
 * checks, taking the next lock is the one check a lock period allows: everyone else waits for
 * it to end. A refused claim changes nothing — not the count, not how long anything lasts.
 * KEYS: the guesser's count, the guesser's lock, the address's count.
 * ARGV: free checks, the window and the longest lock (seconds), '1' to ask for the bot check.
 */
const CLAIM = `
if redis.call('EXISTS', KEYS[2]) == 1 then return {0, 'locked'} end
local free = tonumber(ARGV[1])
if ARGV[4] == '1' and tonumber(redis.call('GET', KEYS[3]) or '0') >= free then
  return {0, 'bot_check'}
end
local n = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
if n > free then
  redis.call('SET', KEYS[2], '1', 'EX', math.min(60 * 2 ^ (n - free - 1), tonumber(ARGV[3])))
end
redis.call('INCR', KEYS[3])
if redis.call('TTL', KEYS[3]) < 0 then redis.call('EXPIRE', KEYS[3], ARGV[2]) end
return {n, 'ok'}`;

/** The right password: the guesser starts over, and its claim is taken off the address. */
const SUCCEED = `
redis.call('DEL', KEYS[1], KEYS[2])
if tonumber(redis.call('GET', KEYS[3]) or '0') > 0 then redis.call('DECR', KEYS[3]) end
return 0`;

export function createRateLimiter(redis: Redis, options: { prefix: string; secret: string }) {
  const keyOf = (bucket: string, subject: string) =>
    `${options.prefix}:dash:rl:${bucket}:${createHmac('sha256', options.secret)
      .update(`${bucket}:${subject}`)
      .digest('base64url')
      .slice(0, 32)}`;
  /** A guesser's count and lock, and its address's count of checks that didn't succeed. */
  const attemptKeys = (guesser: string, email: string) => {
    const key = keyOf('guesser', guesser);
    return [`${key}:fails`, `${key}:lock`, keyOf('guessed', email)] as const;
  };

  const limiter: RateLimiter = {
    async hit(bucket, subject, limit) {
      const key = keyOf(bucket, subject);
      const [[, count], [, ttl]] = (await redis.multi().incr(key).ttl(key).exec()) as [
        [null, number],
        [null, number],
      ];
      if (ttl < 0) await redis.expire(key, limit.windowSeconds);
      if (count > limit.max) {
        return { ok: false, retryAfter: Math.max(1, ttl < 0 ? limit.windowSeconds : ttl) };
      }
      return { ok: true, retryAfter: 0 };
    },

    async beginAttempt(guesser, email, askBotCheck) {
      const [attempt, outcome] = (await redis.eval(
        CLAIM,
        3,
        ...attemptKeys(guesser, email),
        FREE_FAILURES,
        WINDOW_SECONDS,
        MAX_LOCK_SECONDS,
        askBotCheck ? '1' : '0',
      )) as [number, 'ok' | 'locked' | 'bot_check'];
      return outcome === 'ok' ? { allowed: true, attempt } : { allowed: false, reason: outcome };
    },

    async failedAttempt(guesser, email, attempt) {
      const [, lock, guessed] = attemptKeys(guesser, email);
      // A miss keeps the address's count for another hour (the bot check stays on).
      const steps = redis.multi().expire(guessed, WINDOW_SECONDS);
      if (attempt === FREE_FAILURES) steps.set(lock, '1', 'EX', 60);
      await steps.exec();
    },

    async succeededAttempt(guesser, email) {
      await redis.eval(SUCCEED, 3, ...attemptKeys(guesser, email));
    },

    async forgetAttempts(email, guessers) {
      const keys = guessers.flatMap((guesser) => attemptKeys(guesser, email).slice(0, 2));
      await redis.del(keyOf('guessed', email), ...keys);
    },
  };
  return limiter;
}

/** "Try again in 3 minutes." */
export function waitWords(seconds: number): string {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}
