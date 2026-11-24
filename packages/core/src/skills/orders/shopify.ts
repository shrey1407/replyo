import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { VerifiedIdentity } from '../../identity.js';
import {
  OrderSourceAuthError,
  type OrderRecord,
  type OrderSource,
  type OrderState,
  type PaymentState,
} from './model.js';

/**
 * Orders from a Shopify store, live, through its Admin GraphQL API, as an app the owner created
 * for their store (PLAN Phase 5: "custom-app token first"). Two kinds of credentials work:
 * - a custom app's Admin API access token (apps made in the store admin before 1 Jan 2026;
 *   the token doesn't expire);
 * - a Dev Dashboard app's client ID and secret (every app since): Replyo trades them for a
 *   24-hour token (the client-credentials grant), keeps it in memory and gets a new one a
 *   minute before it runs out. There is no refresh token.
 * Shopify's default access is
 * the last 60 days of orders (EC-F06). The core still checks every order against the verified
 * customer (D-048) and the number asked for.
 *
 * Checked against shopify.dev on 24 Nov 2026 (API 2026-10): throttling is HTTP 200 with
 * `THROTTLED` in `errors`; a bad token is 401, a store flagged for fraud 403; phone and email are
 * protected customer data the app must be granted. Shopify's search *ignores* a filter it
 * doesn't know and returns everything — so nothing here trusts a search to have filtered.
 */

export const SHOPIFY_API_VERSION = '2026-10';
export const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

export type ShopifyCredentials =
  { accessToken: string } | { clientId: string; clientSecret: string };

export interface ShopifyOptions {
  /** kurta-corner.myshopify.com */
  shop: string;
  credentials: ShopifyCredentials;
  /** Where the shop's API lives: https://<shop>, or the fake Shopify in tests. */
  baseUrl?: (shop: string) => string;
  apiVersion?: string;
}

/** 24-hour tokens from the client-credentials grant, per shop and app, in this process only. */
const tokens = new Map<string, { token: string; expiresAt: number }>();

const shopBase = (options: ShopifyOptions) =>
  (options.baseUrl ?? ((shop) => `https://${shop}`))(options.shop).replace(/\/+$/, '');

/** The token to call the API with: the custom app's, or a fresh-enough one from the grant. */
async function accessToken(
  options: ShopifyOptions,
  signal: AbortSignal,
  renew = false,
): Promise<string> {
  const credentials = options.credentials;
  if ('accessToken' in credentials) return credentials.accessToken;
  // The secret is part of the key: new or wrong credentials never reuse an old token.
  const secretHash = createHash('sha256').update(credentials.clientSecret).digest('hex');
  const key = `${options.shop}:${credentials.clientId}:${secretHash}`;
  const cached = tokens.get(key);
  if (!renew && cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
  const res = await fetch(`${shopBase(options)}/admin/oauth/access_token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    }),
    signal,
  });
  if (res.status >= 400 && res.status < 500) {
    throw new OrderSourceAuthError(`Shopify refused the app's credentials (HTTP ${res.status})`);
  }
  const body = z
    .object({ access_token: z.string().min(10), expires_in: z.number().int().positive() })
    .safeParse(await res.json().catch(() => undefined));
  if (!res.ok || !body.success) throw new Error(`Shopify gave no token (HTTP ${res.status})`);
  tokens.set(key, {
    token: body.data.access_token,
    expiresAt: Date.now() + body.data.expires_in * 1000,
  });
  return body.data.access_token;
}

const ORDER_FIELDS = `
  name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus
  email phone paymentGatewayNames
  shippingAddress { phone }
  billingAddress { phone }
  customer { defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
  fulfillments(first: 5) { displayStatus estimatedDeliveryAt trackingInfo(first: 1) { company number url } }
  lineItems(first: 10) { nodes { name quantity } }`;

export const SHOPIFY_QUERIES = {
  byName: `query ReplyoOrderByName($query: String!) {
  orders(first: 5, query: $query) { nodes { ${ORDER_FIELDS} } }
}`,
  byCustomer: `query ReplyoCustomerOrders($query: String!) {
  customers(first: 3, query: $query) {
    nodes { orders(first: 5, sortKey: CREATED_AT, reverse: true) { nodes { ${ORDER_FIELDS} } } }
  }
}`,
  shop: `query ReplyoShop { shop { name } }`,
} as const;

const ShopifyOrder = z.object({
  name: z.string(),
  createdAt: z.string().nullish(),
  cancelledAt: z.string().nullish(),
  displayFinancialStatus: z.string().nullish(),
  displayFulfillmentStatus: z.string().nullish(),
  email: z.string().nullish(),
  phone: z.string().nullish(),
  paymentGatewayNames: z.array(z.string()).nullish(),
  shippingAddress: z.object({ phone: z.string().nullish() }).nullish(),
  billingAddress: z.object({ phone: z.string().nullish() }).nullish(),
  customer: z
    .object({
      defaultEmailAddress: z.object({ emailAddress: z.string().nullish() }).nullish(),
      defaultPhoneNumber: z.object({ phoneNumber: z.string().nullish() }).nullish(),
    })
    .nullish(),
  fulfillments: z
    .array(
      z.object({
        displayStatus: z.string().nullish(),
        estimatedDeliveryAt: z.string().nullish(),
        trackingInfo: z
          .array(
            z.object({
              company: z.string().nullish(),
              number: z.string().nullish(),
              url: z.string().nullish(),
            }),
          )
          .nullish(),
      }),
    )
    .nullish(),
  lineItems: z
    .object({ nodes: z.array(z.object({ name: z.string(), quantity: z.number().nullish() })) })
    .nullish(),
});
type ShopifyOrder = z.infer<typeof ShopifyOrder>;

const GraphQlResponse = z.object({
  data: z.unknown().nullish(),
  errors: z
    .array(
      z.object({
        message: z.string().nullish(),
        extensions: z.object({ code: z.string().nullish() }).nullish(),
      }),
    )
    .nullish(),
});

const FULFILMENT: Record<string, OrderState> = {
  FULFILLED: 'shipped',
  PARTIALLY_FULFILLED: 'partly_shipped',
  IN_PROGRESS: 'packed',
  ON_HOLD: 'on_hold',
  RESTOCKED: 'returned',
  REQUEST_DECLINED: 'on_hold',
};

const DELIVERY: Record<string, OrderState> = {
  DELIVERED: 'delivered',
  OUT_FOR_DELIVERY: 'out_for_delivery',
  ATTEMPTED_DELIVERY: 'out_for_delivery',
  IN_TRANSIT: 'shipped',
};

function paymentOf(order: ShopifyOrder): PaymentState {
  const status = order.displayFinancialStatus ?? '';
  const cod = (order.paymentGatewayNames ?? []).some((g) => /cash on delivery|\bcod\b/i.test(g));
  if (status === 'PAID') return 'paid';
  if (status === 'REFUNDED') return 'refunded';
  if (status === 'PARTIALLY_REFUNDED') return 'partly_refunded';
  if (['PENDING', 'AUTHORIZED', 'PARTIALLY_PAID'].includes(status)) {
    return cod ? 'cash_on_delivery' : 'pending';
  }
  return cod ? 'cash_on_delivery' : 'unknown';
}

/** Shopify's statuses → where the order is (EC-F08). */
export function shopifyRecord(order: ShopifyOrder): OrderRecord {
  const payment = paymentOf(order);
  const fulfilments = order.fulfillments ?? [];
  const delivered = fulfilments
    .map((f) => DELIVERY[f.displayStatus ?? ''])
    .find((state) => state !== undefined);
  const state: OrderState = order.cancelledAt
    ? 'cancelled'
    : payment === 'refunded'
      ? 'refunded'
      : (delivered ?? FULFILMENT[order.displayFulfillmentStatus ?? ''] ?? 'placed');
  const tracked = fulfilments.find((f) => f.trackingInfo?.length)?.trackingInfo?.[0];
  const eta = fulfilments.find((f) => f.estimatedDeliveryAt)?.estimatedDeliveryAt;
  return {
    number: order.name,
    state,
    payment,
    rawStatus: [order.displayFulfillmentStatus, order.displayFinancialStatus]
      .filter(Boolean)
      .join(', '),
    owner: {
      phones: [
        order.phone,
        order.shippingAddress?.phone,
        order.billingAddress?.phone,
        order.customer?.defaultPhoneNumber?.phoneNumber,
      ].filter((p): p is string => Boolean(p)),
      emails: [order.email, order.customer?.defaultEmailAddress?.emailAddress].filter(
        (e): e is string => Boolean(e),
      ),
    },
    items: (order.lineItems?.nodes ?? []).map((item) => ({
      name: item.name,
      ...(item.quantity ? { quantity: item.quantity } : {}),
    })),
    ...(tracked?.url && /^https?:\/\//.test(tracked.url) ? { trackingUrl: tracked.url } : {}),
    ...(tracked?.number ? { trackingNumber: tracked.number } : {}),
    ...(tracked?.company ? { carrier: tracked.company } : {}),
    ...(eta ? { eta: eta.slice(0, 10) } : {}),
    ...(order.createdAt ? { placedAt: new Date(order.createdAt) } : {}),
  };
}

/** One GraphQL call, retried once when Shopify throttles us (EC-F04). */
async function graphql(
  options: ShopifyOptions,
  query: string,
  variables: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const url = `${shopBase(options)}/admin/api/${options.apiVersion ?? SHOPIFY_API_VERSION}/graphql.json`;
  let renewed = false;
  for (let attempt = 1; ; attempt += 1) {
    const token = await accessToken(options, signal, renewed);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shopify-access-token': token },
      body: JSON.stringify({ query, variables }),
      signal,
    });
    // A grant token can be revoked before it runs out: get a new one, once.
    if (res.status === 401 && !renewed && 'clientId' in options.credentials) {
      renewed = true;
      continue;
    }
    if (res.status === 401) throw new OrderSourceAuthError('Shopify refused the token (HTTP 401)');
    if (res.status === 403) throw new OrderSourceAuthError('Shopify refused the store (HTTP 403)');
    const body = GraphQlResponse.safeParse(await res.json().catch(() => undefined));
    const codes = body.success ? (body.data.errors ?? []).map((e) => e.extensions?.code ?? '') : [];
    const throttled = res.status === 429 || codes.includes('THROTTLED');
    if (throttled && attempt === 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      continue;
    }
    if (codes.includes('ACCESS_DENIED')) {
      throw new OrderSourceAuthError('Shopify says the app may not read orders (check its scopes)');
    }
    if (!res.ok || !body.success || codes.length > 0) {
      throw new Error(
        `Shopify answered HTTP ${res.status}${codes.length ? ` (${codes.join(', ')})` : ''}`,
      );
    }
    return body.data.data;
  }
}

/** Shopify's search syntax treats quotes, colons and brackets specially: keep only plain text. */
const searchable = (value: string) => value.replace(/["\\:()]/g, ' ').trim();

export function shopifyOrderSource(options: ShopifyOptions): OrderSource {
  const orders = (data: unknown) =>
    z
      .object({ orders: z.object({ nodes: z.array(ShopifyOrder) }) })
      .parse(data)
      .orders.nodes.map(shopifyRecord);
  return {
    async find(number, signal) {
      // Order names usually carry the shop's "#": "1042" is searched as "#1042".
      const name = number.key === number.digits ? `#${number.digits}` : searchable(number.typed);
      const data = await graphql(
        options,
        SHOPIFY_QUERIES.byName,
        { query: `name:${name}` },
        signal,
      );
      return orders(data);
    },
    async recent(identity: VerifiedIdentity, since: Date, signal) {
      // Customers, not orders: the orders search has no phone filter. Email is quoted for an
      // exact match.
      const queries = [
        ...(identity.phoneE164 ? [`phone:${searchable(identity.phoneE164)}`] : []),
        ...(identity.email ? [`email:"${searchable(identity.email)}"`] : []),
      ];
      const found: OrderRecord[] = [];
      for (const query of queries) {
        const data = await graphql(options, SHOPIFY_QUERIES.byCustomer, { query }, signal);
        const parsed = z
          .object({
            customers: z.object({
              nodes: z.array(z.object({ orders: z.object({ nodes: z.array(ShopifyOrder) }) })),
            }),
          })
          .parse(data);
        for (const customer of parsed.customers.nodes) {
          found.push(...customer.orders.nodes.map(shopifyRecord));
        }
      }
      return found.filter((order) => !order.placedAt || order.placedAt >= since);
    },
  };
}

/** Checks credentials before saving them: a fresh token (never a cached one), one tiny query. */
export async function checkShopifyToken(
  options: ShopifyOptions,
  signal: AbortSignal,
): Promise<string> {
  await accessToken(options, signal, true);
  const data = await graphql(options, SHOPIFY_QUERIES.shop, {}, signal);
  return z.object({ shop: z.object({ name: z.string() }) }).parse(data).shop.name;
}
