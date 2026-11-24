import * as Sentry from '@sentry/node';
import { maskDeep, maskString } from './mask.js';

type SentryEvent = Sentry.Event;
type SentryBreadcrumb = Sentry.Breadcrumb;

/** Keeps only the method and a masked path; headers, cookies, bodies and query strings are dropped. */
function scrubRequest(request: SentryEvent['request']): SentryEvent['request'] {
  if (!request) return request;
  let url: string | undefined;
  if (request.url) {
    try {
      const parsed = new URL(request.url);
      url = maskString(`${parsed.origin}${parsed.pathname}`);
    } catch {
      url = maskString(request.url.split('?')[0] ?? '');
    }
  }
  return { method: request.method, url };
}

/** Removes personal data and secrets from an error event before it leaves the process. */
export function scrubEvent<T extends SentryEvent>(event: T): T {
  const scrubbed: T = { ...event };
  delete scrubbed.user;
  delete scrubbed.server_name;
  if (scrubbed.request) scrubbed.request = scrubRequest(scrubbed.request);
  if (scrubbed.message) scrubbed.message = maskString(scrubbed.message);
  if (scrubbed.exception?.values) {
    scrubbed.exception = {
      ...scrubbed.exception,
      values: scrubbed.exception.values.map((exception) => ({
        ...exception,
        value: exception.value ? maskString(exception.value) : exception.value,
        stacktrace: exception.stacktrace && {
          ...exception.stacktrace,
          // Local variables can hold anything, including message text.
          frames: exception.stacktrace.frames?.map(({ vars: _vars, ...frame }) => frame),
        },
      })),
    };
  }
  if (scrubbed.breadcrumbs) scrubbed.breadcrumbs = scrubbed.breadcrumbs.map(scrubBreadcrumb);
  if (scrubbed.extra) scrubbed.extra = maskDeep(scrubbed.extra) as SentryEvent['extra'];
  if (scrubbed.contexts) scrubbed.contexts = maskDeep(scrubbed.contexts) as SentryEvent['contexts'];
  if (scrubbed.tags) scrubbed.tags = maskDeep(scrubbed.tags) as SentryEvent['tags'];
  return scrubbed;
}

/** HTTP breadcrumbs carry URLs — and Telegram puts the bot token inside every API URL. */
export function scrubBreadcrumb(breadcrumb: SentryBreadcrumb): SentryBreadcrumb {
  return {
    ...breadcrumb,
    message: breadcrumb.message ? maskString(breadcrumb.message) : breadcrumb.message,
    data: breadcrumb.data ? (maskDeep(breadcrumb.data) as SentryBreadcrumb['data']) : undefined,
  };
}

export interface SentryConfig {
  dsn: string | undefined;
  environment: string;
  release?: string;
}

/** Sentry is optional: with no DSN (local development) nothing is sent anywhere. */
export function initSentry({ dsn, environment, release }: SentryConfig): boolean {
  if (!dsn) return false;
  Sentry.init({
    dsn,
    environment,
    release,
    // Sentry 11 collects all of these by default. Each one could carry customer data
    // (message text, phone numbers, prompts), so every one is switched off.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: 0,
    maxBreadcrumbs: 50,
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
  return true;
}

/** Reports an error with optional context; the context is masked too. */
export function reportError(err: unknown, context?: Record<string, unknown>): void {
  Sentry.captureException(
    err,
    context ? { extra: maskDeep(context) as Record<string, unknown> } : undefined,
  );
}

/** Waits (briefly) for queued error reports to be sent, e.g. during shutdown. */
export async function flushErrorReports(timeoutMs = 2_000): Promise<void> {
  await Sentry.flush(timeoutMs);
}
