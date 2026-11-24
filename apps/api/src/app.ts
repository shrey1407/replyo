import type { Logger } from '@replyo/observability';
import { runReadinessChecks, uuidv7, type ReadinessCheck } from '@replyo/shared';
import express, {
  type ErrorRequestHandler,
  type Express,
  type RequestHandler,
  type Router,
} from 'express';
import helmet from 'helmet';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      requestId: string;
      log: Logger;
    }
  }
}

export interface AppDependencies {
  logger: Logger;
  readinessChecks: readonly ReadinessCheck[];
  /** Feature routers mounted by later phases (webhooks, dashboard API). */
  routers?: readonly Router[];
  /** True once shutdown has begun: /readyz turns 503 so the load balancer stops sending traffic. */
  isShuttingDown?: () => boolean;
  /** Called for unexpected (5xx) errors, e.g. to report them to Sentry. */
  onError?: (err: unknown) => void;
}

const INCOMING_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const QUIET_PATHS = new Set(['/healthz', '/readyz']);

/** Gives every request an ID (echoed in `x-request-id`) and a child logger, and logs the outcome. */
function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get('x-request-id');
    const requestId = incoming && INCOMING_REQUEST_ID.test(incoming) ? incoming : uuidv7();
    res.locals.requestId = requestId;
    res.locals.log = logger.child({ request_id: requestId });
    res.setHeader('x-request-id', requestId);

    const started = process.hrtime.bigint();
    res.on('finish', () => {
      // The route pattern, never the raw URL: paths and query strings can carry secrets
      // (e.g. the Telegram webhook key).
      const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
      const entry = {
        method: req.method,
        route,
        status: res.statusCode,
        duration_ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      };
      if (QUIET_PATHS.has(req.path)) res.locals.log.debug(entry, 'request');
      else res.locals.log.info(entry, 'request');
    });
    next();
  };
}

function errorHandler(logger: Logger, onError?: (err: unknown) => void): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const log = res.locals.log ?? logger;
    const status = (err as { status?: unknown }).status;
    const clientError = typeof status === 'number' && status >= 400 && status < 500;
    if (clientError) {
      log.warn({ err }, 'request rejected');
    } else {
      log.error({ err }, 'request failed');
      onError?.(err);
    }
    // Clients get a generic error and the request ID to quote; details stay in the logs.
    res.status(clientError ? status : 500).json({
      error: clientError ? 'bad_request' : 'internal_error',
      request_id: res.locals.requestId,
    });
  };
}

export function createApp({
  logger,
  readinessChecks,
  routers = [],
  isShuttingDown = () => false,
  onError,
}: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(requestContext(logger));

  /** Liveness: the process is up. Never checks dependencies, so a database blip can't restart it. */
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  /** Readiness: may this instance take traffic right now? */
  app.get('/readyz', async (_req, res) => {
    if (isShuttingDown()) {
      res.status(503).json({ status: 'shutting_down' });
      return;
    }
    const result = await runReadinessChecks(readinessChecks);
    for (const failure of result.failures) {
      res.locals.log.warn({ check: failure.name, err: failure.error }, 'readiness check failed');
    }
    res
      .status(result.ready ? 200 : 503)
      .json({ status: result.ready ? 'ready' : 'not_ready', checks: result.checks });
  });

  for (const router of routers) app.use(router);

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use(errorHandler(logger, onError));
  return app;
}
