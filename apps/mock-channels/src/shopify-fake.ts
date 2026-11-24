import { randomBytes } from 'node:crypto';
import type { Logger } from '@replyo/observability';
import express, { Router } from 'express';

/**
 * A fake Shopify Admin GraphQL API, for development and CI (D-034: fakes for vendors tests
 * can't reach). It answers Replyo's three queries (told apart by operation name) in Shopify's
 * shape, as checked against shopify.dev on 24 Nov 2026 (API 2026-10):
 * - a custom app's token, or a Dev Dashboard app's client credentials traded for a 24-hour
 *   token (`/admin/oauth/access_token`);
 * - throttling as HTTP 200 with `THROTTLED` in `errors`, a bad token as 401;
 * - and Shopify's quirk that a search filter it doesn't understand is ignored, returning
 *   everything (`ignoreFilters`), so tests prove Replyo never trusts a search to have filtered.
 * Control endpoints set up a shop, its orders and failures.
 */

/** An order as Shopify's GraphQL returns it (only the fields Replyo asks for). */
export type FakeShopifyOrder = Record<string, unknown> & { name: string };

interface FakeShop {
  name: string;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  /** Tokens handed out by the client-credentials grant. */
  issued: Set<string>;
  orders: FakeShopifyOrder[];
  failures: { status?: number; code?: string; remaining: number }[];
  ignoreFilters: boolean;
  calls: { operation: string; query?: string; at: number }[];
}

export interface ShopSetup {
  name?: string;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  orders?: FakeShopifyOrder[];
  ignoreFilters?: boolean;
}

const operationOf = (query: string) => /query\s+(\w+)/.exec(query)?.[1] ?? 'unknown';
const nameKey = (name: string) => name.replace(/^#/, '').trim().toLowerCase();
const plain = (value: string) => value.replace(/^"|"$/g, '').trim().toLowerCase();

export class FakeShopify {
  private readonly shops = new Map<string, FakeShop>();

  constructor(private readonly logger?: Logger) {}

  setShop(domain: string, setup: ShopSetup): void {
    this.shops.set(domain, {
      name: setup.name ?? domain,
      accessToken: setup.accessToken,
      clientId: setup.clientId,
      clientSecret: setup.clientSecret,
      issued: new Set(),
      orders: setup.orders ?? [],
      failures: [],
      ignoreFilters: setup.ignoreFilters ?? false,
      calls: [],
    });
  }

  addOrders(domain: string, orders: FakeShopifyOrder[]): void {
    this.shop(domain)?.orders.push(...orders);
  }

  /** The next `times` GraphQL calls fail: an HTTP status, or an error code in a 200. */
  failNext(domain: string, failure: { status?: number; code?: string; times?: number }): void {
    this.shop(domain)?.failures.push({ ...failure, remaining: failure.times ?? 1 });
  }

  /** The owner revoked the app: every token stops working. */
  revoke(domain: string): void {
    const shop = this.shop(domain);
    if (!shop) return;
    shop.accessToken = undefined;
    shop.issued.clear();
  }

  calls(domain: string): FakeShop['calls'] {
    return this.shop(domain)?.calls ?? [];
  }

  reset(): void {
    this.shops.clear();
  }

  private shop(domain: string): FakeShop | undefined {
    return this.shops.get(domain);
  }

  token(domain: string, form: Record<string, unknown>): [number, unknown] {
    const shop = this.shop(domain);
    if (
      !shop ||
      form.grant_type !== 'client_credentials' ||
      !shop.clientId ||
      form.client_id !== shop.clientId ||
      form.client_secret !== shop.clientSecret
    ) {
      return [400, { error: 'invalid_client' }];
    }
    const token = `shpat_${randomBytes(16).toString('hex')}`;
    shop.issued.add(token);
    return [200, { access_token: token, scope: 'read_orders,read_customers', expires_in: 86_399 }];
  }

  graphql(
    domain: string,
    token: string | undefined,
    body: Record<string, unknown>,
  ): [number, unknown] {
    const shop = this.shop(domain);
    if (!shop || !token || (token !== shop.accessToken && !shop.issued.has(token))) {
      return [
        401,
        { errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' },
      ];
    }
    const query = typeof body.query === 'string' ? body.query : '';
    const variables = (body.variables ?? {}) as Record<string, unknown>;
    const search = typeof variables.query === 'string' ? variables.query : undefined;
    const operation = operationOf(query);
    shop.calls.push({ operation, ...(search ? { query: search } : {}), at: Date.now() });

    const failure = shop.failures.find((f) => f.remaining > 0);
    if (failure) {
      failure.remaining -= 1;
      if (failure.status) return [failure.status, { errors: [{ message: 'injected' }] }];
      return [200, { errors: [{ message: 'injected', extensions: { code: failure.code } }] }];
    }

    switch (operation) {
      case 'ReplyoShop':
        return [200, { data: { shop: { name: shop.name } } }];
      case 'ReplyoOrderByName': {
        const wanted = /^name:(.+)$/.exec(search ?? '')?.[1];
        const nodes =
          shop.ignoreFilters || !wanted
            ? shop.orders
            : shop.orders.filter((o) => nameKey(o.name) === nameKey(wanted));
        return [200, { data: { orders: { nodes: nodes.slice(0, 5) } } }];
      }
      case 'ReplyoCustomerOrders': {
        const [field = '', ...rest] = (search ?? '').split(':');
        const value = plain(rest.join(':'));
        const matches = (o: FakeShopifyOrder) => {
          const customer = (o.customer ?? {}) as {
            defaultPhoneNumber?: { phoneNumber?: string };
            defaultEmailAddress?: { emailAddress?: string };
          };
          return field === 'phone'
            ? customer.defaultPhoneNumber?.phoneNumber === value
            : field === 'email'
              ? customer.defaultEmailAddress?.emailAddress?.toLowerCase() === value
              : true; // an unknown filter: everything, as Shopify does
        };
        const nodes = shop.ignoreFilters ? shop.orders : shop.orders.filter(matches);
        const created = (o: FakeShopifyOrder) =>
          typeof o.createdAt === 'string' ? o.createdAt : '';
        const newest = [...nodes].sort((a, b) => created(b).localeCompare(created(a)));
        return [
          200,
          {
            data: {
              customers: {
                nodes: newest.length ? [{ orders: { nodes: newest.slice(0, 5) } }] : [],
              },
            },
          },
        ];
      }
      default:
        this.logger?.debug({ operation }, 'fake Shopify: query not implemented');
        return [200, { errors: [{ message: `unknown query ${operation}` }] }];
    }
  }
}

export function shopifyFakeRouter(fake: FakeShopify): Router {
  const router = Router();

  router.post(
    '/shopify/:shop/admin/oauth/access_token',
    express.urlencoded({ extended: false, limit: '16kb' }),
    (req, res) => {
      const [status, body] = fake.token(
        String(req.params.shop),
        (req.body ?? {}) as Record<string, unknown>,
      );
      res.status(status).json(body);
    },
  );

  router.post(
    '/shopify/:shop/admin/api/:version/graphql.json',
    express.json({ limit: '256kb' }),
    (req, res) => {
      const [status, body] = fake.graphql(
        String(req.params.shop),
        req.header('x-shopify-access-token'),
        (req.body ?? {}) as Record<string, unknown>,
      );
      res.status(status).json(body);
    },
  );

  // ---- Control API: set up a shop, its orders and failures ----
  router.use('/_control/shopify', express.json({ limit: '1mb' }));

  router.post('/_control/shopify/:shop', (req, res) => {
    fake.setShop(String(req.params.shop), (req.body ?? {}) as ShopSetup);
    res.status(204).end();
  });

  router.post('/_control/shopify/:shop/failures', (req, res) => {
    fake.failNext(
      String(req.params.shop),
      (req.body ?? {}) as { status?: number; code?: string; times?: number },
    );
    res.status(204).end();
  });

  router.post('/_control/shopify/:shop/revoke', (req, res) => {
    fake.revoke(String(req.params.shop));
    res.status(204).end();
  });

  router.get('/_control/shopify/:shop/calls', (req, res) => {
    res.json(fake.calls(String(req.params.shop)));
  });

  return router;
}
