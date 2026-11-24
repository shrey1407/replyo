import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/index.js';

const secretPart = `AA${'y'.repeat(33)}`;
const telegramToken = `987654321:${secretPart}`;
const phone = '+91 98765 43210';

/** Captures what the logger writes, exactly as it would reach stdout. */
function capture() {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'test',
    env: 'test',
    level: 'debug',
    destination: { write: (line: string) => void lines.push(line) },
  });
  const records = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, lines, records };
}

describe('createLogger', () => {
  it('writes one JSON object per line with service, env, level label and ISO time', () => {
    const { logger, records } = capture();
    logger.info({ conversation_id: 'c1' }, 'hello');
    expect(records()[0]).toMatchObject({
      level: 'info',
      service: 'test',
      env: 'test',
      conversation_id: 'c1',
      msg: 'hello',
    });
    expect(String(records()[0]!.time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('never lets secrets, phone numbers or message text reach the output', () => {
    const { logger, lines } = capture();
    const child = logger.child({ request_id: 'r1', caller: phone });
    child.info({ url: `https://api.telegram.org/bot${telegramToken}/getMe` }, 'calling Telegram');
    child.info({ text: 'my number is 9876543210' }, 'message received');
    child.warn(`customer ${phone} retried`);
    child.info('format args: %s', `bot${telegramToken}`);
    child.error({ err: new Error(`timeout calling bot${telegramToken}`) });
    child.error(new Error(`failed for ${phone}`));

    const output = lines.join('\n');
    expect(output).not.toContain(secretPart);
    expect(output).not.toContain('98765');
    expect(output).not.toContain('9876543210');
    expect(output).not.toContain('my number is');
  });

  it('masks bindings on children and grandchildren (pino resets formatters for children)', () => {
    const { logger, lines } = capture();
    const grandchild = logger.child({ caller: phone }).child({ token: telegramToken });
    grandchild.setBindings({ email: 'owner@example.com' });
    grandchild.info('nested');
    const output = lines.join('\n');
    expect(output).not.toContain('98765');
    expect(output).not.toContain(secretPart);
    expect(output).not.toContain('owner@example.com');
  });

  it('logs errors as structured, masked objects with a masked message', () => {
    const { logger, records } = capture();
    logger.error(new Error(`could not reach ${phone}`));
    const record = records()[0]!;
    expect(record.msg).toBe('could not reach +91******3210');
    expect(record.err).toMatchObject({ type: 'Error', message: 'could not reach +91******3210' });
  });
});
