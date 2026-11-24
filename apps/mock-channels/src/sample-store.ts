import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router, type Request } from 'express';

/**
 * A sample store with its own order API: the reference for Replyo's "your own API" connector
 * (D-048, D-085), written the way a business would write it. Before answering, it checks that
 * the request really comes from Replyo — the HMAC-SHA256 signature over the version, the
 * timestamp, the method, the path with its query and the body's SHA-256 — and that the
 * timestamp is within 5 minutes (no replays). It answers in the documented shape:
 *
 *   GET /sample-store/api/orders/<number>      → 200 {"order": {...}} or 404
 *   GET /sample-store/api/orders?phone=…&email=…&customer_id=…&since=YYYY-MM-DD
 *                                              → 200 {"orders": [...]}
 *
 * Tests can make it misbehave — answer with someone else's order, a malformed body, slowly, or
 * with a redirect — to prove Replyo never shows what it shouldn't.
 */

export interface SampleOrder {
  number: string;
  status: string;
  phone?: string;
  email?: string;
  customer_id?: string;
  tracking_url?: string;
  tracking_number?: string;
  carrier?: string;
  eta?: string;
  items?: { name: string; quantity?: number }[];
  placed_at?: string;
}

export type SampleStoreMode = 'normal' | 'wrong_customer' | 'malformed' | 'slow' | 'redirect';

export class SampleStore {
  secret?: string;
  orders: SampleOrder[] = [];
  mode: SampleStoreMode = 'normal';
  /** What arrived, signature checked or not: for tests. */
  readonly requests: { path: string; signed: boolean }[] = [];

  configure(setup: { secret?: string; orders?: SampleOrder[]; mode?: SampleStoreMode }): void {
    if (setup.secret !== undefined) this.secret = setup.secret;
    if (setup.orders !== undefined) this.orders = setup.orders;
    this.mode = setup.mode ?? 'normal';
  }

  reset(): void {
    this.secret = undefined;
    this.orders = [];
    this.mode = 'normal';
    this.requests.length = 0;
  }

  /** The check a business's server makes on every request from Replyo. */
  verify(req: Request): boolean {
    if (!this.secret) return false;
    const timestamp = Number(req.header('x-replyo-timestamp'));
    const signature = req.header('x-replyo-signature') ?? '';
    if (!Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
    const bodyHash = createHash('sha256').update('').digest('hex');
    const expected = `v1=${createHmac('sha256', this.secret)
      .update(`v1:${timestamp}:${req.method}:${req.originalUrl}:${bodyHash}`)
      .digest('hex')}`;
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

const digits = (value: string) => value.replace(/\D/g, '');

export function sampleStoreRouter(store: SampleStore): Router {
  const router = Router();

  router.get(['/sample-store/api/orders', '/sample-store/api/orders/:number'], async (req, res) => {
    const signed = store.verify(req);
    store.requests.push({ path: req.originalUrl, signed });
    if (!signed) {
      res.status(401).json({ error: 'bad signature' });
      return;
    }
    switch (store.mode) {
      case 'slow':
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        break;
      case 'redirect':
        res.redirect(302, 'http://169.254.169.254/latest/meta-data/');
        return;
      case 'malformed':
        res.json({ order: { id: 1, total: 'lots' }, orders: 'none' });
        return;
      case 'wrong_customer': {
        // A bug on the business's side: somebody else's order for any number.
        const other = {
          number: String(req.params.number ?? '1'),
          status: 'Shipped',
          phone: '+919000000000',
        };
        res.json(req.params.number ? { order: other } : { orders: [other] });
        return;
      }
      case 'normal':
        break;
    }
    if (req.params.number) {
      const wanted = digits(String(req.params.number));
      const order = store.orders.find((o) => digits(o.number) === wanted);
      if (!order) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      res.json({ order });
      return;
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone : undefined;
    const email = typeof req.query.email === 'string' ? req.query.email.toLowerCase() : undefined;
    const since = typeof req.query.since === 'string' ? req.query.since : '0000';
    res.json({
      orders: store.orders.filter(
        (o) =>
          ((phone && o.phone === phone) || (email && o.email?.toLowerCase() === email)) &&
          (o.placed_at ?? '9999') >= since,
      ),
    });
  });

  // ---- Control API: the secret Replyo was given, the orders, and how to misbehave ----
  router.post('/_control/sample-store', express.json({ limit: '1mb' }), (req, res) => {
    store.configure((req.body ?? {}) as Parameters<SampleStore['configure']>[0]);
    res.status(204).end();
  });

  router.get('/_control/sample-store/requests', (_req, res) => {
    res.json(store.requests);
  });

  return router;
}
