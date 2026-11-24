import { createPool, databaseReadinessCheck } from '@replyo/db';
import { createLogger } from '@replyo/observability';
import { redisReadinessCheck } from '@replyo/shared';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_REDIS_URL, testUrls } from '../../../test/support.js';
import { createApp } from '../src/app.js';

const logger = createLogger({ service: 'api-test', level: 'silent' });
const pool = createPool(testUrls.app, {
  applicationName: 'test-api',
  max: 2,
  onError: () => undefined,
});
// Like the api: no offline queue, so a missing connection fails fast instead of hanging.
const redis = new Redis(TEST_REDIS_URL, {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  lazyConnect: true,
});
// Nothing listens on port 1: a Redis that is down.
const deadRedis = new Redis('redis://127.0.0.1:1', {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  retryStrategy: () => null,
  lazyConnect: true,
});
deadRedis.on('error', () => undefined);

beforeAll(() => redis.connect());

afterAll(async () => {
  await pool.end();
  redis.disconnect();
  deadRedis.disconnect();
});

describe('/readyz against real dependencies', () => {
  it('is ready when PostgreSQL has the schema and Redis answers', async () => {
    const app = createApp({
      logger,
      readinessChecks: [databaseReadinessCheck(pool, 1), redisReadinessCheck(redis)],
    });
    const res = await request(app).get('/readyz');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ checks: { database: 'ok', redis: 'ok' } });
  });

  it('is not ready when Redis is down or the schema is older than the code', async () => {
    const app = createApp({
      logger,
      readinessChecks: [databaseReadinessCheck(pool, 99), redisReadinessCheck(deadRedis)],
    });
    const res = await request(app).get('/readyz');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ checks: { database: 'fail', redis: 'fail' } });
  });
});
