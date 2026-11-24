/**
 * Live events over Redis (D-064): IDs that only grow, reads that resume after any ID, pokes that
 * wake listeners, nothing but IDs stored, and failures the send queue can retry.
 */
import { randomBytes } from 'node:crypto';
import { web } from '@replyo/channels';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_REDIS_URL } from '../../../test/support.js';
import { waitFor } from '../../../test/wait.js';
import {
  compareEventIds,
  createLivePublisher,
  createLiveReader,
  createLiveSubscriber,
  liveKeys,
} from '../src/index.js';

const prefix = `test-live-${randomBytes(4).toString('hex')}`;
const redis = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 1 });
const subscriberConnection = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
const publisher = createLivePublisher(redis, { prefix, maxLength: 5 });
const reader = createLiveReader(redis, { prefix });
const subscriber = createLiveSubscriber(subscriberConnection, { prefix });
const target = () => ({ tenantId: 't1', conversationId: randomBytes(6).toString('hex') });

afterAll(async () => {
  await subscriber.close();
  redis.disconnect();
});

describe('live events', () => {
  it('appends events with growing IDs, and reads them after any ID', async () => {
    const chat = target();
    const a = await publisher.publish(chat, { type: 'message', messageId: 'm1' });
    const b = await publisher.publish(chat, { type: 'typing', typing: true });
    expect(compareEventIds(a, b)).toBeLessThan(0);
    expect(await reader.after(chat, '0-0')).toEqual([
      { id: a, event: { type: 'message', messageId: 'm1' } },
      { id: b, event: { type: 'typing', typing: true } },
    ]);
    expect(await reader.after(chat, a)).toEqual([
      { id: b, event: { type: 'typing', typing: true } },
    ]);
    expect(await reader.lastId(chat)).toBe(b);
    expect(await reader.firstId(chat)).toBe(a);
    // Only IDs are stored, and the stream expires when the chat goes quiet.
    const fields = await redis.xrange(liveKeys(chat, prefix).stream, '-', '+');
    expect(fields.flatMap(([, f]) => f)).toEqual([
      't',
      'message',
      'm',
      'm1',
      't',
      'typing',
      'y',
      '1',
    ]);
    expect(await redis.pttl(liveKeys(chat, prefix).stream)).toBeGreaterThan(0);
  });

  it('keeps only the latest events, so a very old position is detectably gone', async () => {
    const chat = target();
    const first = await publisher.publish(chat, { type: 'message', messageId: 'old' });
    for (let i = 0; i < 300; i += 1)
      await publisher.publish(chat, { type: 'typing', typing: i % 2 === 0 });
    const oldest = await reader.firstId(chat);
    expect(compareEventIds(first, oldest!)).toBeLessThan(0);
  });

  it('wakes the listeners of a conversation, and only those', async () => {
    const chat = target();
    const other = target();
    let woken = 0;
    let wrong = 0;
    const stop = subscriber.listen(chat, () => (woken += 1));
    const stopOther = subscriber.listen(other, () => (wrong += 1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await publisher.publish(chat, { type: 'message', messageId: 'm2' });
    await waitFor(() => woken > 0 || undefined, { what: 'the poke' });
    expect(wrong).toBe(0);
    stop();
    stopOther();
  });

  it('fails in a way the send queue retries when Redis is unreachable', async () => {
    const dead = new Redis('redis://127.0.0.1:1', {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      lazyConnect: true,
    });
    dead.on('error', () => undefined);
    const broken = createLivePublisher(dead, { prefix, timeoutMs: 500 });
    const error = await broken
      .publish(target(), { type: 'message', messageId: 'm3' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(web.WebDeliveryError);
    expect(web.classifyWebError(error).action).toBe('retry');
    dead.disconnect();
  });
});
