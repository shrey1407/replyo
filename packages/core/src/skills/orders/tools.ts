import { z } from 'zod';
import type { VerifiedIdentity } from '../../identity.js';
import { defineCoreTool, type CoreToolContext } from '../tool.js';
import { openOrderSource } from './connector.js';
import {
  belongsTo,
  orderNumberKeys,
  orderView,
  OrderSourceAuthError,
  sameOrderNumber,
  type OrderRecord,
} from './model.js';

/**
 * The order tools (D-015, ARCHITECTURE §6 "Tools"). The AI chooses *what* to look up — an
 * order number, or "my recent orders" — never *whose*: the customer is only what the channel
 * vouched for (core/identity.ts, TRACKS contract 1), checked against every order whatever its
 * source. A wrong customer's order and no order at all give the very same answer (EC-F02).
 * Together the two tools allow 5 lookups an hour per customer (EC-F03).
 */

const ORDER_LOOKUPS = { group: 'order_lookup', perHour: 5 } as const;
/** "My recent orders" means the last 60 days (EC-F06, T-24). */
export const RECENT_ORDER_DAYS = 60;
/** A phone shared on Telegram is asked for again after 90 days (D-036, EC-N26). */
export const SHARED_PHONE_DAYS = 90;
const DAY_MS = 86_400_000;

const NOT_FOUND = {
  found: false,
  details:
    'No order with that number for this customer. Never guess an order; offer a person if they need more help.',
};

/** What the channel vouched for, if anything: a Telegram phone only while it's fresh. */
export function verifiedCustomer(ctx: CoreToolContext): VerifiedIdentity | undefined {
  const session = ctx.session;
  if (!session) return undefined;
  const identity: VerifiedIdentity = { ...session.identity };
  if (session.channel === 'telegram' && identity.phoneE164) {
    const verifiedAt = session.phoneVerifiedAt?.getTime() ?? 0;
    if (ctx.now.getTime() - verifiedAt > SHARED_PHONE_DAYS * DAY_MS) delete identity.phoneE164;
  }
  return identity.phoneE164 || identity.email || identity.userId ? identity : undefined;
}

/**
 * Nothing verified yet: the turn sends a fixed message instead of the AI's — on Telegram with
 * the "Share my phone number" button, on the web asking to log in (D-082).
 */
function identityNeeded(ctx: CoreToolContext) {
  const channel = ctx.session!.channel;
  if (channel === 'telegram') ctx.effects.identityNeeded = 'share_phone';
  if (channel === 'web') ctx.effects.identityNeeded = 'log_in';
  return channel === 'whatsapp'
    ? {
        status: 'identity_needed',
        details: "This chat can't be used to look up orders. Offer a person.",
      }
    : { status: 'identity_needed', details: 'The message asking them to verify is sent for you.' };
}

const UNAVAILABLE: Record<'none' | 'failing' | 'not_configured', string> = {
  none: "This business hasn't connected its orders to the assistant. Offer a person.",
  failing: "Order lookups aren't working right now. Say you can't check, and offer a person.",
  not_configured: "Order lookups aren't set up here. Offer a person.",
};

/** The source, the customer and the call; an auth failure marks the connector failing. */
async function withSource<T>(
  ctx: CoreToolContext,
  work: (
    source: Extract<Awaited<ReturnType<typeof openOrderSource>>, { source: unknown }>['source'],
    identity: VerifiedIdentity,
    pepper: string,
  ) => Promise<T>,
): Promise<T | Record<string, unknown>> {
  if (!ctx.session) return { status: 'unavailable', details: 'Order lookups need a real chat.' };
  const identity = verifiedCustomer(ctx);
  if (!identity) return identityNeeded(ctx);
  const opened = await openOrderSource(ctx.db, ctx.tenantId, ctx.services);
  if ('unavailable' in opened)
    return { status: 'unavailable', details: UNAVAILABLE[opened.unavailable] };
  try {
    return await work(opened.source, identity, ctx.services.pepper ?? '');
  } catch (err) {
    if (err instanceof OrderSourceAuthError) await opened.markFailing(err.message);
    throw err;
  }
}

export const getOrderStatusTool = defineCoreTool({
  name: 'get_order_status',
  description:
    'The status of one of the customer\'s own orders, by its order number ("1042", "#1042", ' +
    '"ORD-1042"): where it is, its items, tracking. Only ever finds orders of the person ' +
    'chatting. Never ask for a phone number or email for this.',
  input: z.object({ order_number: z.string().trim().min(1).max(64) }),
  skills: ['orders'],
  limit: ORDER_LOOKUPS,
  run: (input, ctx) =>
    withSource(ctx, async (source, identity, pepper) => {
      const number = orderNumberKeys(input.order_number);
      if (!number) return NOT_FOUND;
      const candidates = await source.find(number, ctx.signal);
      const order = candidates.find(
        (candidate) =>
          sameOrderNumber(candidate.number, number) && belongsTo(candidate, identity, pepper),
      );
      return order ? { found: true, order: orderView(order) } : NOT_FOUND;
    }),
});

export const listMyRecentOrdersTool = defineCoreTool({
  name: 'list_my_recent_orders',
  description:
    "The customer's own orders from the last 60 days, newest first (at most 3). Use it when " +
    'they ask about "my order" without a number, then let them pick one.',
  input: z.object({}),
  skills: ['orders'],
  limit: ORDER_LOOKUPS,
  run: (_input, ctx) =>
    withSource(ctx, async (source, identity, pepper) => {
      const since = new Date(ctx.now.getTime() - RECENT_ORDER_DAYS * DAY_MS);
      const seen = new Set<string>();
      const orders = (await source.recent(identity, since, ctx.signal))
        .filter((order) => belongsTo(order, identity, pepper))
        .filter((order) => !order.placedAt || order.placedAt >= since)
        .filter((order) => !seen.has(order.number) && seen.add(order.number))
        .sort(
          (a: OrderRecord, b: OrderRecord) =>
            (b.placedAt?.getTime() ?? 0) - (a.placedAt?.getTime() ?? 0),
        )
        .slice(0, 3);
      return orders.length > 0
        ? { orders: orders.map(orderView) }
        : { orders: [], details: 'No orders in the last 60 days for this customer.' };
    }),
});
