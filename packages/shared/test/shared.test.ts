import { describe, expect, it, vi } from 'vitest';
import {
  createShutdown,
  isUuid,
  runReadinessChecks,
  TimeoutError,
  uuidv7,
  withTimeout,
} from '../src/index.js';

const silentLogger = { info: vi.fn(), error: vi.fn() };

describe('uuidv7', () => {
  it('produces RFC 9562 version-7 UUIDs', () => {
    const id = uuidv7();
    expect(isUuid(id)).toBe(true);
    expect(id[14]).toBe('7');
    expect('89ab').toContain(id[19]);
  });

  it('puts the timestamp first, so IDs sort by creation time', () => {
    const earlier = uuidv7(Date.UTC(2026, 0, 1));
    const later = uuidv7(Date.UTC(2026, 0, 2));
    expect([later, earlier].sort()).toEqual([earlier, later]);
  });

  it('never repeats', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => uuidv7(0)));
    expect(ids.size).toBe(10_000);
  });

  it('keeps the order of IDs made in the same millisecond, even past 4,096 of them', () => {
    // A frozen clock just ahead of any ID made so far.
    const at = Date.now() + 1_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const ids = Array.from({ length: 10_000 }, () => uuidv7());
      expect(new Set(ids).size).toBe(10_000);
      expect([...ids].sort()).toEqual(ids);
      // The first ones carry the clock's millisecond.
      expect(parseInt(ids[0]!.replace(/-/g, '').slice(0, 12), 16)).toBe(at);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps an explicit time exactly', () => {
    const at = Date.UTC(2025, 0, 1);
    expect(parseInt(uuidv7(at).replace(/-/g, '').slice(0, 12), 16)).toBe(at);
  });

  it('rejects malformed IDs', () => {
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid("'; drop table tenants; --")).toBe(false);
    expect(isUuid(42)).toBe(false);
  });
});

describe('withTimeout', () => {
  it('passes through a fast result', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 100, 'fast')).resolves.toBe('ok');
  });

  it('fails a slow promise with TimeoutError', async () => {
    const never = new Promise(() => {});
    await expect(withTimeout(never, 10, 'slow')).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe('runReadinessChecks', () => {
  it('reports each dependency, without failing fast', async () => {
    const result = await runReadinessChecks(
      [
        { name: 'database', check: () => Promise.resolve() },
        { name: 'redis', check: () => Promise.reject(new Error('down')) },
        { name: 'slow', check: () => new Promise(() => {}) },
      ],
      20,
    );
    expect(result.ready).toBe(false);
    expect(result.checks).toEqual({ database: 'ok', redis: 'fail', slow: 'fail' });
    expect(result.failures.map((f) => f.name)).toEqual(['redis', 'slow']);
  });
});

describe('createShutdown', () => {
  it('closes handlers in reverse order and keeps going after a failure', async () => {
    const order: string[] = [];
    const shutdown = createShutdown({ timeoutMs: 1_000, logger: silentLogger });
    shutdown.register({ name: 'database', close: () => void order.push('database') });
    shutdown.register({
      name: 'redis',
      close: () => {
        order.push('redis');
        throw new Error('boom');
      },
    });
    shutdown.register({ name: 'http', close: () => void order.push('http') });

    await expect(shutdown.run('test')).resolves.toBe(false);
    expect(order).toEqual(['http', 'redis', 'database']);
  });

  it('runs only once, however many times it is asked', async () => {
    const close = vi.fn();
    const shutdown = createShutdown({ timeoutMs: 1_000, logger: silentLogger });
    shutdown.register({ name: 'x', close });
    await Promise.all([shutdown.run('a'), shutdown.run('b')]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('gives up after the time limit instead of hanging', async () => {
    const shutdown = createShutdown({ timeoutMs: 20, logger: silentLogger });
    shutdown.register({ name: 'stuck', close: () => new Promise(() => {}) });
    await expect(shutdown.run('test')).resolves.toBe(false);
  });
});
