import { identityHash } from '@replyo/crypto';
import type { Redis } from 'ioredis';

/**
 * Abuse limits for the chat API (ARCHITECTURE §18.10, T-36): per visitor, IP, key and bot, in
 * Redis, as fixed windows. Keys hold IDs and keyed hashes only — an IP address is never stored
 * as is. If Redis is down, requests are let through (the daily AI budget still holds): a chat
 * that works beats a perfect limit.
 */

export interface ChatLimits {
  sessionsPerIpPerMinute: number;
  sessionsPerBotPerMinute: number;
  messagesPerVisitorPerMinute: number;
  messagesPerVisitorPerDay: number;
  messagesPerIpPerMinute: number;
  messagesPerKeyPerMinute: number;
  messagesPerBotPerMinute: number;
  eventConnectsPerSessionPerMinute: number;
  eventConnectsPerIpPerMinute: number;
  /** Server-to-server calls with a secret key. */
  serverMessagesPerKeyPerMinute: number;
  /** More new sessions a minute than this, and a bot is under attack: the bot check switches on. */
  botCheckSessionsPerMinute: number;
  /** How long the bot check stays on once it switched on. */
  botCheckMinutes: number;
}

export const DEFAULT_CHAT_LIMITS: ChatLimits = {
  sessionsPerIpPerMinute: 20,
  sessionsPerBotPerMinute: 600,
  messagesPerVisitorPerMinute: 12,
  messagesPerVisitorPerDay: 400,
  messagesPerIpPerMinute: 40,
  messagesPerKeyPerMinute: 1_200,
  messagesPerBotPerMinute: 2_400,
  eventConnectsPerSessionPerMinute: 30,
  eventConnectsPerIpPerMinute: 120,
  serverMessagesPerKeyPerMinute: 600,
  botCheckSessionsPerMinute: 120,
  botCheckMinutes: 30,
};

export interface LimitRule {
  /** Which limit, for logs and tests. */
  name: string;
  key: string;
  max: number;
  windowMs: number;
}

export type LimitResult = { ok: true } | { ok: false; rule: string; retryAfterMs: number };

// INCR, and start the window on the first hit; returns the count and the time left.
const WINDOW = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local left = redis.call('PTTL', KEYS[1])
if left < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) left = tonumber(ARGV[1]) end
return { count, left }`;

export const MINUTE = 60_000;
export const DAY = 24 * 3_600_000;

export interface RateLimiter {
  /** Counts one hit against every rule; the first rule over its limit says how long to wait. */
  hit(rules: readonly LimitRule[]): Promise<LimitResult>;
  /** Counts without limiting (the bot check's attack detector). */
  count(key: string, windowMs: number): Promise<number>;
  flag(key: string, ms: number): Promise<void>;
  flagged(key: string): Promise<boolean>;
}

export function createRateLimiter(
  redis: Redis,
  onError: (err: unknown) => void = () => undefined,
): RateLimiter {
  const run = async (key: string, windowMs: number): Promise<[number, number]> => {
    const [count, left] = (await redis.eval(WINDOW, 1, key, String(windowMs))) as [number, number];
    return [Number(count), Number(left)];
  };
  return {
    async hit(rules) {
      try {
        const results = await Promise.all(rules.map((rule) => run(rule.key, rule.windowMs)));
        for (const [i, [count, left]] of results.entries()) {
          const rule = rules[i]!;
          if (count > rule.max) {
            return { ok: false, rule: rule.name, retryAfterMs: Math.max(left, 1_000) };
          }
        }
        return { ok: true };
      } catch (err) {
        onError(err);
        return { ok: true };
      }
    },
    async count(key, windowMs) {
      try {
        return (await run(key, windowMs))[0];
      } catch (err) {
        onError(err);
        return 0;
      }
    },
    async flag(key, ms) {
      await redis.set(key, '1', 'PX', ms).catch(onError);
    },
    async flagged(key) {
      try {
        return (await redis.exists(key)) === 1;
      } catch (err) {
        onError(err);
        return false;
      }
    },
  };
}

/** Limit keys: namespaced by account where one is known (`<prefix>:t:<tenant>:…`). */
export function limitKeys(prefix: string, pepper: string) {
  const ipHash = (ip: string) => identityHash(pepper, 'ip', ip).toString('base64url').slice(0, 22);
  return {
    ip: (ip: string, what: string) => `${prefix}:rl:ip:${ipHash(ip)}:${what}`,
    bot: (tenantId: string, botId: string, what: string) =>
      `${prefix}:t:${tenantId}:rl:bot:${botId}:${what}`,
    key: (tenantId: string, keyId: string, what: string) =>
      `${prefix}:t:${tenantId}:rl:key:${keyId}:${what}`,
    contact: (tenantId: string, contactId: string, what: string) =>
      `${prefix}:t:${tenantId}:rl:contact:${contactId}:${what}`,
    session: (tenantId: string, sessionId: string, what: string) =>
      `${prefix}:t:${tenantId}:rl:session:${sessionId}:${what}`,
    botCheck: (tenantId: string, botId: string) => `${prefix}:t:${tenantId}:botcheck:${botId}`,
  };
}
