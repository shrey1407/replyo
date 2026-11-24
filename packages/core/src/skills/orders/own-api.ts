import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import type { VerifiedIdentity } from '../../identity.js';
import { FetchRefusedError, type SafeFetcher } from '../../knowledge/safe-fetch.js';
import { stateFromText, type OrderRecord, type OrderSource } from './model.js';

/**
 * "Your own API" (D-048, D-085): a business exposes two small endpoints and Replyo reads its
 * orders live —
 *
 *   GET <base>/orders/<number>                       → 200 {"order": {...}} or 404
 *   GET <base>/orders?phone=<E.164>&email=…&customer_id=…&since=<YYYY-MM-DD>
 *                                                    → 200 {"orders": [...]}
 *
 * Every request is signed with the business's secret (HMAC-SHA256 over the version, the
 * timestamp, the method, the path with its query, and the body's SHA-256), so the business
 * knows it's Replyo; it should refuse timestamps more than 5 minutes off (replays). Replyo
 * calls HTTPS only, through the SSRF-safe fetcher (T-38), without following redirects, waits at
 * most the tool's 5 seconds, and checks the answer's shape. Whatever comes back, the core does
 * the identity match itself.
 */

export const SIGNATURE_HEADER = 'x-replyo-signature';
export const TIMESTAMP_HEADER = 'x-replyo-timestamp';

/** `v1=<hex>`: HMAC-SHA256(secret, "v1:<timestamp>:<METHOD>:<path?query>:<sha256 hex of body>"). */
export function signOrderRequest(
  secret: string,
  request: { method: string; path: string; timestamp: number; body?: string },
): string {
  const bodyHash = createHash('sha256')
    .update(request.body ?? '')
    .digest('hex');
  const payload = `v1:${request.timestamp}:${request.method.toUpperCase()}:${request.path}:${bodyHash}`;
  return `v1=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const ApiOrder = z.object({
  number: z.string().trim().min(1).max(64),
  status: z.string().trim().min(1).max(64),
  phone: z.string().max(32).nullish(),
  email: z.string().max(320).nullish(),
  customer_id: z.string().max(128).nullish(),
  tracking_url: z
    .string()
    .max(2000)
    .regex(/^https?:\/\//)
    .nullish(),
  tracking_number: z.string().max(64).nullish(),
  carrier: z.string().max(64).nullish(),
  eta: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}/)
    .nullish(),
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        quantity: z.number().int().positive().max(10_000).nullish(),
      }),
    )
    .max(50)
    .nullish(),
  placed_at: z.iso.datetime({ offset: true }).nullish(),
});
type ApiOrder = z.infer<typeof ApiOrder>;

function recordOf(order: ApiOrder): OrderRecord {
  const { state, payment } = stateFromText(order.status);
  return {
    number: order.number,
    state,
    payment,
    rawStatus: order.status,
    owner: {
      ...(order.phone ? { phones: [order.phone] } : {}),
      ...(order.email ? { emails: [order.email] } : {}),
      ...(order.customer_id ? { customerIds: [order.customer_id] } : {}),
    },
    items: (order.items ?? []).map((item) => ({
      name: item.name,
      ...(item.quantity ? { quantity: item.quantity } : {}),
    })),
    ...(order.tracking_url ? { trackingUrl: order.tracking_url } : {}),
    ...(order.tracking_number ? { trackingNumber: order.tracking_number } : {}),
    ...(order.carrier ? { carrier: order.carrier } : {}),
    ...(order.eta ? { eta: order.eta.slice(0, 10) } : {}),
    ...(order.placed_at ? { placedAt: new Date(order.placed_at) } : {}),
  };
}

export interface OwnApiOptions {
  /** https://shop.example/replyo */
  endpoint: string;
  secret: string;
  fetcher: SafeFetcher;
  /** Local development and tests only: the sample store speaks plain http. */
  allowHttp?: boolean;
  now?: () => number;
}

/** A malformed answer, or a status other than 200/404: the tool says it can't check. */
export class OwnApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OwnApiError';
  }
}

export function ownApiOrderSource(options: OwnApiOptions): OrderSource {
  const base = new URL(options.endpoint.replace(/\/+$/, ''));
  if (base.protocol !== 'https:' && !(options.allowHttp && base.protocol === 'http:')) {
    throw new OwnApiError('the order API must use https');
  }

  /** The parsed JSON answer; undefined for a 404. */
  async function get(path: string, signal: AbortSignal): Promise<unknown> {
    const url = new URL(base.href);
    url.pathname = `${base.pathname.replace(/\/+$/, '')}${path.split('?')[0]}`;
    url.search = path.includes('?') ? path.slice(path.indexOf('?')) : '';
    const timestamp = Math.floor((options.now?.() ?? Date.now()) / 1000);
    const signedPath = `${url.pathname}${url.search}`;
    try {
      const res = await options.fetcher(url.toString(), {
        maxBytes: 256 * 1024,
        timeoutMs: 4_500,
        maxRedirects: 0,
        accept: 'application/json',
        signal,
        headers: {
          [TIMESTAMP_HEADER]: String(timestamp),
          [SIGNATURE_HEADER]: signOrderRequest(options.secret, {
            method: 'GET',
            path: signedPath,
            timestamp,
          }),
        },
      });
      try {
        return JSON.parse(res.body.toString('utf8')) as unknown;
      } catch {
        throw new OwnApiError('the order API did not answer with JSON');
      }
    } catch (err) {
      if (err instanceof FetchRefusedError && err.status === 404) return undefined;
      throw err;
    }
  }

  return {
    async find(number, signal) {
      const body = await get(`/orders/${encodeURIComponent(number.typed)}`, signal);
      if (body === undefined) return [];
      const parsed = z.object({ order: ApiOrder }).safeParse(body);
      if (!parsed.success) throw new OwnApiError('the order API answered in an unexpected shape');
      return [recordOf(parsed.data.order)];
    },
    async recent(identity: VerifiedIdentity, since: Date, signal) {
      const query = new URLSearchParams();
      if (identity.phoneE164) query.set('phone', identity.phoneE164);
      if (identity.email) query.set('email', identity.email);
      if (identity.userId) query.set('customer_id', identity.userId);
      query.set('since', since.toISOString().slice(0, 10));
      const body = await get(`/orders?${query.toString()}`, signal);
      if (body === undefined) return [];
      const parsed = z.object({ orders: z.array(ApiOrder).max(50) }).safeParse(body);
      if (!parsed.success) throw new OwnApiError('the order API answered in an unexpected shape');
      return parsed.data.orders.map(recordOf);
    },
  };
}
