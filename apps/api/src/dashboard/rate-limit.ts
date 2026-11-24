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

export interface RateLimiter {
  /** Counts one hit; `retryAfter` (seconds) when over the limit. */
  hit(bucket: string, subject: string, limit: Limit): Promise<{ ok: boolean; retryAfter: number }>;
  /**
   * Claims one password check for an address BEFORE the password is checked, so a burst of
   * guesses sent in parallel can't all get through (EC-I08). Five checks an hour run freely; the
   * fifth failure locks the address for a minute; after a lock ends, one more check is allowed,
   * and the next lock doubles — 1, 2, 4 … up to 60 minutes. A success clears it all.
   */
  beginAttempt(
    bucket: string,
    subject: string,
  ): Promise<{ allowed: boolean; retryAfter: number; attempt: number }>;
  /** The check failed: the fifth failure starts the first lock. */
  failedAttempt(bucket: string, subject: string, attempt: number): Promise<void>;
  clearFailures(bucket: string, subject: string): Promise<void>;
}

export const FREE_FAILURES = 5;
const MAX_LOCK_SECONDS = 3_600;

export function createRateLimiter(redis: Redis, options: { prefix: string; secret: string }) {
  const keyOf = (bucket: string, subject: string) =>
    `${options.prefix}:dash:rl:${bucket}:${createHmac('sha256', options.secret)
      .update(`${bucket}:${subject}`)
      .digest('base64url')
      .slice(0, 32)}`;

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

    async beginAttempt(bucket, subject) {
      const key = keyOf(bucket, subject);
      // INCR is atomic: however many requests arrive at once, each gets its own number.
      const attempt = await redis.incr(`${key}:fails`);
      await redis.expire(`${key}:fails`, 3_600);
      if (attempt <= FREE_FAILURES) return { allowed: true, retryAfter: 0, attempt };
      // Past the free checks: one check per lock period. Taking the lock (NX) is that check;
      // everyone else waits for it to end.
      const seconds = Math.min(60 * 2 ** (attempt - FREE_FAILURES - 1), MAX_LOCK_SECONDS);
      if ((await redis.set(`${key}:lock`, '1', 'EX', seconds, 'NX')) === 'OK') {
        return { allowed: true, retryAfter: 0, attempt };
      }
      const ttl = await redis.ttl(`${key}:lock`);
      return { allowed: false, retryAfter: ttl > 0 ? ttl : seconds, attempt };
    },

    async failedAttempt(bucket, subject, attempt) {
      if (attempt !== FREE_FAILURES) return;
      await redis.set(`${keyOf(bucket, subject)}:lock`, '1', 'EX', 60);
    },

    async clearFailures(bucket, subject) {
      const key = keyOf(bucket, subject);
      await redis.del(`${key}:fails`, `${key}:lock`);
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
