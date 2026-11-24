import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { maskDeep, maskString } from './mask.js';

export type { Logger } from 'pino';

export interface LoggerConfig {
  /** Which process is logging: api, worker, migrate, mock-channels. */
  service: string;
  level?: LoggerOptions['level'];
  /** Deployment environment (APP_ENV). */
  env?: string;
  /** Where to write; stdout by default. Tests pass an in-memory stream. */
  destination?: DestinationStream;
}

const maskArg = (arg: unknown) => (typeof arg === 'string' ? maskString(arg) : maskDeep(arg));

/**
 * JSON logs (one line per event) with request/job IDs. Everything passes through the
 * masking layer: the merge object, child bindings, the message and its format arguments,
 * and errors (message, stack and cause chain). See D-023.
 */
export function createLogger({ service, level = 'info', env, destination }: LoggerConfig): Logger {
  const options: LoggerOptions = {
    level,
    base: { service, ...(env ? { env } : {}) },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      bindings: (bindings) => maskDeep(bindings) as Record<string, unknown>,
      log: (object) => maskDeep(object) as Record<string, unknown>,
    },
    // maskDeep already turns errors into masked plain objects; pino's own error
    // serializer would undo that.
    serializers: { err: (value: unknown) => value },
    hooks: {
      logMethod(args, method) {
        const [first, ...rest] = args as unknown[];
        // pino derives the message from an error's text when none is given; mask it ourselves.
        if (first instanceof Error) {
          const message = typeof rest[0] === 'string' ? rest.shift() : first.message;
          method.apply(this, [{ err: first }, maskString(String(message)), ...rest.map(maskArg)]);
          return;
        }
        if (
          first !== null &&
          typeof first === 'object' &&
          (first as { err?: unknown }).err instanceof Error &&
          typeof rest[0] !== 'string'
        ) {
          const err = (first as { err: Error }).err;
          method.apply(this, [first, maskString(err.message), ...rest.map(maskArg)]);
          return;
        }
        method.apply(this, args.map(maskArg) as Parameters<typeof method>);
      },
    },
  };
  const logger = destination ? pino(options, destination) : pino(options);
  maskChildBindings(logger);
  return logger;
}

/**
 * pino applies `formatters.bindings` only to the root logger: every `child()` resets it.
 * So we mask bindings ourselves. Children are created with `Object.create(parent)`, so
 * they inherit these wrappers and the masking holds at every depth.
 */
function maskChildBindings(logger: Logger): void {
  // Both are re-bound with .call(this) below, so detaching them is safe.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const originalChild = logger.child;
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const originalSetBindings = logger.setBindings;
  logger.child = function maskedChild(this: Logger, bindings, childOptions) {
    return originalChild.call(this, maskDeep(bindings) as typeof bindings, childOptions);
  } as Logger['child'];
  logger.setBindings = function maskedSetBindings(this: Logger, bindings) {
    originalSetBindings.call(this, maskDeep(bindings) as typeof bindings);
  };
}
