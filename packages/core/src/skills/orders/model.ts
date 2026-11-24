import { identityHash } from '@replyo/crypto';
import type { VerifiedIdentity } from '../../identity.js';
import { normalizeEmail, normalizePhone } from '../contact-details.js';

/**
 * Orders, whatever their source (Shopify, an order CSV, the business's own API), in one shape.
 * Who an order belongs to (`owner`) is used only to match the verified customer — it is never
 * shown to the AI or the customer (D-015): no phone, no email, no address ever leaves here.
 */

export const ORDER_STATES = [
  'placed',
  'packed',
  'shipped',
  'partly_shipped',
  'out_for_delivery',
  'delivered',
  'on_hold',
  'cancelled',
  'refunded',
  'returned',
  'unknown',
] as const;
export type OrderState = (typeof ORDER_STATES)[number];

export type PaymentState =
  'paid' | 'pending' | 'cash_on_delivery' | 'refunded' | 'partly_refunded' | 'unknown';

export interface OrderOwner {
  phones?: string[];
  emails?: string[];
  /** A CSV keeps only keyed hashes of the phone and email (D-083). */
  phoneHashes?: Buffer[];
  emailHashes?: Buffer[];
  /** The owner's own customer IDs (their API), matched against a logged-in web user. */
  customerIds?: string[];
}

export interface OrderRecord {
  /** As the shop writes it: "#1042". */
  number: string;
  state: OrderState;
  payment: PaymentState;
  /** The source's own word, kept for the owner's sake. */
  rawStatus?: string;
  owner: OrderOwner;
  items: { name: string; quantity?: number }[];
  trackingUrl?: string;
  trackingNumber?: string;
  carrier?: string;
  /** YYYY-MM-DD. */
  eta?: string;
  placedAt?: Date;
}

export interface OrderNumber {
  /** Letters and digits only, upper-case: "1042", "ORD1042". */
  key: string;
  /** The digits alone, so "1042" finds "ORD-1042". */
  digits?: string;
  /** As typed, without the words around it: "1042", "ORD-1042". */
  typed: string;
}

/** "#1042", "order no 1042", "ORD-1042" → the forms we look an order up by (EC-F01). */
export function orderNumberKeys(input: string): OrderNumber | undefined {
  let rest = input.trim();
  for (;;) {
    const next = rest.replace(/^(?:order|no\.?|number|num|id|#|:|-)\s*/i, '').trim();
    if (next === rest) break;
    rest = next;
  }
  const key = rest.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!key || key.length > 64) return undefined;
  const digits = rest.replace(/\D/g, '');
  return { key, ...(digits ? { digits } : {}), typed: rest.slice(0, 64) };
}

/**
 * Is this the order the person asked for? The same letters and digits, or the same digits when
 * one side is digits only ("1042" is "#1042" and "ORD-1042", but "A-1042" isn't "B-1042"). Checked
 * on every source's answer: a search that ignores its filter must never pick some other order.
 */
export function sameOrderNumber(orderNumber: string, asked: OrderNumber): boolean {
  const order = orderNumberKeys(orderNumber);
  if (!order) return false;
  if (order.key === asked.key) return true;
  const digitsOnly = order.key === order.digits || asked.key === asked.digits;
  return digitsOnly && order.digits !== undefined && order.digits === asked.digits;
}

export const phoneHash = (pepper: string, e164: string) => identityHash(pepper, 'phone', e164);
export const emailHash = (pepper: string, email: string) => identityHash(pepper, 'email', email);

/**
 * Does this order belong to the person chatting? Only their verified phone, email or user ID
 * counts. The core asks this of every order, from every source, so a bug in a business's API
 * can't show one customer another's order (D-048).
 */
export function belongsTo(order: OrderRecord, identity: VerifiedIdentity, pepper: string): boolean {
  const { owner } = order;
  if (identity.phoneE164) {
    if (owner.phones?.some((p) => normalizePhone(p) === identity.phoneE164)) return true;
    const hash = phoneHash(pepper, identity.phoneE164);
    if (owner.phoneHashes?.some((h) => h.equals(hash))) return true;
  }
  if (identity.email) {
    const email = identity.email.toLowerCase();
    if (owner.emails?.some((e) => normalizeEmail(e) === email)) return true;
    const hash = emailHash(pepper, email);
    if (owner.emailHashes?.some((h) => h.equals(hash))) return true;
  }
  if (identity.userId && owner.customerIds?.includes(identity.userId)) return true;
  return false;
}

/** A source's status words → where the order is (EC-F08). Unknown words stay "unknown". */
export function stateFromText(raw: string): { state: OrderState; payment: PaymentState } {
  const s = raw.toLowerCase();
  const payment: PaymentState = /\bcod\b|cash on delivery/.test(s)
    ? 'cash_on_delivery'
    : /partial(?:ly)? refund/.test(s)
      ? 'partly_refunded'
      : /refund/.test(s)
        ? 'refunded'
        : /\bpaid\b/.test(s)
          ? 'paid'
          : /payment pending|unpaid|awaiting payment/.test(s)
            ? 'pending'
            : 'unknown';
  const state: OrderState = /cancel/.test(s)
    ? 'cancelled'
    : /refund/.test(s) && !/partial/.test(s)
      ? 'refunded'
      : /return/.test(s)
        ? 'returned'
        : /out for delivery|\bofd\b/.test(s)
          ? 'out_for_delivery'
          : /\bdelivered\b/.test(s)
            ? 'delivered'
            : /(?:partial(?:ly)?|partly)[\s_-]*(?:shipped|fulfilled|dispatched)/.test(s)
              ? 'partly_shipped'
              : /ship|dispatch|transit|\bfulfilled\b|courier/.test(s)
                ? 'shipped'
                : /pack|ready/.test(s)
                  ? 'packed'
                  : /hold/.test(s)
                    ? 'on_hold'
                    : /placed|pending|confirm|processing|unfulfilled|new|open|received|cod/.test(s)
                      ? 'placed'
                      : 'unknown';
  return { state, payment };
}

const STATE_TEXT: Record<OrderState, string> = {
  placed: 'Order received; it will be packed and shipped soon',
  packed: 'Packed and ready to ship',
  shipped: 'Shipped: on its way',
  partly_shipped: 'Partly shipped: some items are on their way, the rest will follow',
  out_for_delivery: 'Out for delivery today',
  delivered: 'Delivered',
  on_hold: 'On hold: the team is looking into it',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
  returned: 'Returned',
  unknown: 'Status not clear: the team can check',
};

const PAYMENT_TEXT: Record<PaymentState, string | undefined> = {
  paid: 'paid',
  pending: 'payment pending',
  cash_on_delivery: 'cash on delivery: pay when it arrives',
  refunded: 'refunded',
  partly_refunded: 'partly refunded',
  unknown: undefined,
};

/**
 * What the AI may see of an order (EC-F11): where it is, what's in it, how to track it. The AI
 * says it in the customer's language. Never a phone, an email or an address.
 */
export function orderView(order: OrderRecord) {
  return {
    number: order.number,
    status: order.state,
    status_text: STATE_TEXT[order.state],
    ...(PAYMENT_TEXT[order.payment] ? { payment: PAYMENT_TEXT[order.payment] } : {}),
    items: order.items
      .slice(0, 5)
      .map((item) =>
        item.quantity && item.quantity > 1 ? `${item.name} ×${item.quantity}` : item.name,
      ),
    ...(order.trackingUrl ? { tracking_url: order.trackingUrl } : {}),
    ...(order.carrier ? { courier: order.carrier } : {}),
    ...(order.trackingNumber ? { tracking_number: order.trackingNumber } : {}),
    ...(order.eta ? { expected_delivery: order.eta } : {}),
    ...(order.placedAt ? { placed_on: order.placedAt.toISOString().slice(0, 10) } : {}),
  };
}

/** Where orders come from: every source answers the same two questions. */
export interface OrderSource {
  /** Orders with this number (usually one); the core picks the customer's own. */
  find(number: OrderNumber, signal: AbortSignal): Promise<OrderRecord[]>;
  /** This customer's orders since `since`, newest first; the core checks each one again. */
  recent(identity: VerifiedIdentity, since: Date, signal: AbortSignal): Promise<OrderRecord[]>;
}

/** The source refused us for good (a revoked token): the connector is marked failing. */
export class OrderSourceAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderSourceAuthError';
  }
}
