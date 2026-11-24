import { withTimeout } from './timeout.js';

export interface ShutdownHandler {
  name: string;
  close: () => Promise<void> | void;
}

interface ShutdownLogger {
  info(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface Shutdown {
  /** Handlers close in reverse order: register dependencies (DB) before their users (HTTP server). */
  register(handler: ShutdownHandler): void;
  /** Runs every handler once; resolves true if all closed cleanly within the time limit. */
  run(reason: string): Promise<boolean>;
  /** Installs SIGTERM/SIGINT handlers. A second signal forces an immediate exit. */
  listen(): void;
}

export interface ShutdownOptions {
  timeoutMs: number;
  logger: ShutdownLogger;
  exit?: (code: number) => void;
}

/**
 * Graceful shutdown (ARCHITECTURE §4.7): stop taking new work, let in-flight work
 * finish, close connections — and never hang forever.
 */
export function createShutdown({
  timeoutMs,
  logger,
  exit = (code) => process.exit(code),
}: ShutdownOptions): Shutdown {
  const handlers: ShutdownHandler[] = [];
  let running: Promise<boolean> | undefined;

  async function closeAll(): Promise<boolean> {
    let clean = true;
    for (const handler of [...handlers].reverse()) {
      try {
        await handler.close();
        logger.info({ handler: handler.name }, 'closed');
      } catch (err) {
        clean = false;
        logger.error({ err, handler: handler.name }, 'failed to close');
      }
    }
    return clean;
  }

  const shutdown: Shutdown = {
    register(handler) {
      handlers.push(handler);
    },
    run(reason) {
      running ??= (async () => {
        logger.info({ reason }, 'shutting down');
        try {
          return await withTimeout(closeAll(), timeoutMs, 'shutdown');
        } catch (err) {
          logger.error({ err }, 'shutdown did not finish in time');
          return false;
        }
      })();
      return running;
    },
    listen() {
      let signals = 0;
      const onSignal = (signal: NodeJS.Signals) => {
        signals += 1;
        if (signals > 1) {
          logger.error({ signal }, 'second signal received, exiting now');
          exit(1);
          return;
        }
        void shutdown.run(signal).then((clean) => exit(clean ? 0 : 1));
      };
      process.on('SIGTERM', onSignal);
      process.on('SIGINT', onSignal);
    },
  };
  return shutdown;
}
