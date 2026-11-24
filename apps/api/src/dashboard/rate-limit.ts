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
  /** Seconds until a locked subject may try again (0 = not locked). */
  lockedFor(bucket: string, subject: string): Promise<number>;
  /**
   * A failed sign-in: from the 5th failure in an hour, the address is locked for a time that
   * doubles each time — 1, 2, 4 … up to 60 minutes (EC-I08).
   */
  recordFailure(bucket: string, subject: string): Promise<number>;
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

    async lockedFor(bucket, subject) {
      const ttl = await redis.ttl(`${keyOf(bucket, subject)}:lock`);
      return ttl > 0 ? ttl : 0;
    },

    async recordFailure(bucket, subject) {
      const key = keyOf(bucket, subject);
      const failures = await redis.incr(`${key}:fails`);
      await redis.expire(`${key}:fails`, 3_600);
      if (failures < FREE_FAILURES) return 0;
      const seconds = Math.min(60 * 2 ** (failures - FREE_FAILURES), MAX_LOCK_SECONDS);
      await redis.set(`${key}:lock`, '1', 'EX', seconds);
      return seconds;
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
