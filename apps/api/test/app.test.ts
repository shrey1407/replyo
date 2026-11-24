import { createLogger } from '@replyo/observability';
import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

const logger = createLogger({ service: 'api-test', level: 'silent' });
const ok = (name: string) => ({ name, check: () => Promise.resolve() });
const failing = (name: string) => ({ name, check: () => Promise.reject(new Error('down')) });

describe('api app', () => {
  it('answers liveness without touching dependencies', async () => {
    const app = createApp({ logger, readinessChecks: [failing('database')] });
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('is ready only when every dependency is', async () => {
    const ready = await request(
      createApp({ logger, readinessChecks: [ok('database'), ok('redis')] }),
    ).get('/readyz');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ready', checks: { database: 'ok', redis: 'ok' } });

    const notReady = await request(
      createApp({ logger, readinessChecks: [ok('database'), failing('redis')] }),
    ).get('/readyz');
    expect(notReady.status).toBe(503);
    expect(notReady.body).toEqual({
      status: 'not_ready',
      checks: { database: 'ok', redis: 'fail' },
    });
  });

  it('reports not ready while shutting down, so the load balancer drains it', async () => {
    const app = createApp({
      logger,
      readinessChecks: [ok('database')],
      isShuttingDown: () => true,
    });
    const res = await request(app).get('/readyz');
    expect(res.status).toBe(503);
  });

  it('returns JSON 404s and security headers, without advertising Express', async () => {
    const res = await request(createApp({ logger, readinessChecks: [] })).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBeDefined();
  });

  it('gives every response a request ID, keeping a valid incoming one', async () => {
    const app = createApp({ logger, readinessChecks: [] });
    const generated = await request(app).get('/healthz');
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    const kept = await request(app).get('/healthz').set('x-request-id', 'trace-1234abcd');
    expect(kept.headers['x-request-id']).toBe('trace-1234abcd');

    const replaced = await request(app).get('/healthz').set('x-request-id', '<script>');
    expect(replaced.headers['x-request-id']).not.toBe('<script>');
  });

  it('hides error details from clients and reports unexpected errors', async () => {
    const router = Router();
    router.get('/boom', () => {
      throw new Error('database password is hunter2');
    });
    router.get('/bad', () => {
      throw Object.assign(new Error('bad input'), { status: 400 });
    });
    const onError = vi.fn();
    const app = createApp({ logger, readinessChecks: [], routers: [router], onError });

    const boom = await request(app).get('/boom');
    expect(boom.status).toBe(500);
    expect(boom.body).toEqual({
      error: 'internal_error',
      request_id: boom.headers['x-request-id'],
    });
    expect(JSON.stringify(boom.body)).not.toContain('hunter2');
    expect(onError).toHaveBeenCalledTimes(1);

    const bad = await request(app).get('/bad');
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: 'bad_request' });
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
