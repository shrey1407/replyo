import type { Pacer } from '@replyo/core';
import type { Redis } from 'ioredis';

/**
 * Redis-backed rate limits (ARCHITECTURE §4.6): at least 1 s between messages to the same
 * conversation, and a per-bot pause after Telegram's flood control. Keys carry IDs only,
 * namespaced by tenant (`replyo:t:<tenant>:…`).
 */
export function createRedisPacer(redis: Redis, perConversationGapMs = 1_000): Pacer {
  const pauseKey = (tenantId: string, channelId: string) =>
    `replyo:t:${tenantId}:bot:${channelId}:paused`;

  return {
    async acquire({ tenantId, channelId, conversationId }) {
      const paused = await redis.pttl(pauseKey(tenantId, channelId));
      if (paused > 0) return paused;
      const key = `replyo:t:${tenantId}:conv:${conversationId}:pace`;
      if ((await redis.set(key, '1', 'PX', perConversationGapMs, 'NX')) === 'OK') return 0;
      const left = await redis.pttl(key);
      return left > 0 ? left : 50;
    },
    async pauseChannel({ tenantId, channelId }, ms) {
      await redis.set(pauseKey(tenantId, channelId), '1', 'PX', Math.max(1, Math.round(ms)));
    },
  };
}
