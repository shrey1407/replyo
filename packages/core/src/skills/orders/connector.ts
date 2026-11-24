import { randomToken } from '@replyo/crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { count, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { ToolServices } from '../tool.js';
import { csvOrderSource } from './csv.js';
import type { OrderSource } from './model.js';
import { ownApiOrderSource } from './own-api.js';
import {
  checkShopifyToken,
  SHOP_DOMAIN,
  shopifyOrderSource,
  type ShopifyCredentials,
} from './shopify.js';

const { importedOrders, orderConnectors } = schema;

/**
 * Where an account's orders come from (ARCHITECTURE §6, "Order connectors"): Shopify, an order
 * CSV or the business's own API — one per account, shared by its bots. Secrets (the Shopify
 * token, the API's signing secret) are envelope-encrypted and bound to the connector's row
 * (D-044), so a copied ciphertext opens nowhere else.
 */

export const orderSecretContext = (connectorId: string) => `order_connectors.secret:${connectorId}`;

export type ConnectOrderSourceInput =
  | { kind: 'csv' }
  | { kind: 'shopify'; shop: string; credentials: ShopifyCredentials }
  | { kind: 'api'; endpoint: string };

const CREDENTIAL = /^[A-Za-z0-9_-]{16,200}$/;

/** Sealed as JSON: either kind of Shopify credentials. */
const ShopifySecret = z.union([
  z.object({ accessToken: z.string() }),
  z.object({ clientId: z.string(), clientSecret: z.string() }),
]);

export type OrderConnectErrorCode =
  | 'invalid_shop'
  | 'invalid_token'
  | 'token_refused'
  | 'shop_unreachable'
  | 'invalid_endpoint'
  | 'no_keyring';

/** A problem the owner can fix. Messages are safe to show; they never contain the secret. */
export class OrderConnectError extends Error {
  constructor(
    readonly code: OrderConnectErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OrderConnectError';
  }
}

export interface ConnectedOrderSource {
  kind: ConnectOrderSourceInput['kind'];
  /** Only for "your own API": the signing secret, shown once to put on the business's server. */
  secret?: string;
  shopName?: string;
}

function checkEndpoint(raw: string, allowHttp: boolean): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new OrderConnectError('invalid_endpoint', 'That is not a web address.');
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new OrderConnectError('invalid_endpoint', 'The order API must use https.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new OrderConnectError(
      'invalid_endpoint',
      'Give the base address only: no password, query or #fragment.',
    );
  }
  return url.toString().replace(/\/+$/, '');
}

/** Connects (or replaces) the account's order source. */
export async function connectOrderSource(
  db: Db,
  tenantId: string,
  input: ConnectOrderSourceInput,
  services: ToolServices,
): Promise<ConnectedOrderSource> {
  const id = uuidv7();
  let endpoint: string | null = null;
  let secret: string | undefined;
  let shopName: string | undefined;
  if (input.kind === 'shopify') {
    const shop = input.shop
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
    if (!SHOP_DOMAIN.test(shop)) {
      throw new OrderConnectError(
        'invalid_shop',
        'Use the shop’s myshopify.com address, e.g. kurta-corner.myshopify.com.',
      );
    }
    const parts =
      'accessToken' in input.credentials
        ? [input.credentials.accessToken]
        : [input.credentials.clientId, input.credentials.clientSecret];
    if (!parts.every((part) => CREDENTIAL.test(part))) {
      throw new OrderConnectError(
        'invalid_token',
        'Those don’t look like Shopify app credentials.',
      );
    }
    try {
      shopName = await checkShopifyToken(
        { shop, credentials: input.credentials, ...services.shopify },
        AbortSignal.timeout(10_000),
      );
    } catch (err) {
      const refused = (err as Error).name === 'OrderSourceAuthError';
      throw new OrderConnectError(
        refused ? 'token_refused' : 'shop_unreachable',
        refused
          ? 'Shopify refused those credentials. Check the app is installed on the store with read_orders and read_customers.'
          : 'Could not reach that shop. Check its address.',
      );
    }
    endpoint = shop;
    secret = JSON.stringify(input.credentials);
  } else if (input.kind === 'api') {
    endpoint = checkEndpoint(input.endpoint, services.allowHttpOrderApi === true);
    secret = randomToken(32);
  }
  if (secret !== undefined && !services.keyring) {
    throw new OrderConnectError('no_keyring', 'Connecting an order source needs ENCRYPTION_KEYS.');
  }
  await withTenant(db, tenantId, async (tx) => {
    await tx.delete(orderConnectors);
    // Orders from an old CSV mean nothing once another source answers.
    if (input.kind !== 'csv') await tx.delete(importedOrders);
    await tx.insert(orderConnectors).values({
      id,
      tenantId,
      kind: input.kind,
      endpoint,
      ...(secret !== undefined
        ? {
            secretCiphertext: services.keyring!.seal(secret, orderSecretContext(id)),
            keyVersion: services.keyring!.currentVersion,
          }
        : {}),
    });
  });
  return {
    kind: input.kind,
    ...(input.kind === 'api' ? { secret } : {}),
    ...(shopName ? { shopName } : {}),
  };
}

export async function disconnectOrderSource(db: Db, tenantId: string): Promise<boolean> {
  return withTenant(db, tenantId, async (tx) => {
    await tx.delete(importedOrders);
    const removed = await tx.delete(orderConnectors).returning({ id: orderConnectors.id });
    return removed.length > 0;
  });
}

export interface OrderSourceStatus {
  kind: ConnectOrderSourceInput['kind'];
  status: 'active' | 'failing';
  lastError: string | null;
  /** The shop's domain or the API's address: never a secret. */
  endpoint: string | null;
  importedOrders: number;
  since: Date;
}

export async function orderSourceStatus(
  db: Db,
  tenantId: string,
): Promise<OrderSourceStatus | undefined> {
  return withTenant(db, tenantId, async (tx) => {
    const [connector] = await tx.select().from(orderConnectors);
    if (!connector) return undefined;
    const [imported] = await tx.select({ n: count() }).from(importedOrders);
    return {
      kind: connector.kind,
      status: connector.status,
      lastError: connector.lastError,
      endpoint: connector.endpoint,
      importedOrders: imported?.n ?? 0,
      since: connector.updatedAt,
    };
  });
}

export type OpenedOrderSource =
  | { source: OrderSource; markFailing(reason: string): Promise<void> }
  | { unavailable: 'none' | 'failing' | 'not_configured' };

/** The account's order source, ready for a tool to call. */
export async function openOrderSource(
  db: Db,
  tenantId: string,
  services: ToolServices,
): Promise<OpenedOrderSource> {
  const [connector] = await withTenant(db, tenantId, (tx) => tx.select().from(orderConnectors));
  if (!connector) return { unavailable: 'none' };
  // A revoked token stays revoked: don't knock until the owner reconnects (EC-F05).
  if (connector.status === 'failing') return { unavailable: 'failing' };
  const markFailing = async (reason: string) => {
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(orderConnectors)
        .set({ status: 'failing', lastError: reason.slice(0, 200) })
        .where(eq(orderConnectors.id, connector.id)),
    );
  };
  if (connector.kind === 'csv') {
    if (!services.pepper) return { unavailable: 'not_configured' };
    return { source: csvOrderSource(db, tenantId, services.pepper), markFailing };
  }
  if (!services.keyring || !connector.secretCiphertext || !connector.endpoint) {
    return { unavailable: 'not_configured' };
  }
  const secret = services.keyring.open(
    connector.secretCiphertext,
    orderSecretContext(connector.id),
  );
  if (connector.kind === 'shopify') {
    const credentials = ShopifySecret.safeParse(JSON.parse(secret));
    if (!credentials.success) return { unavailable: 'not_configured' };
    return {
      source: shopifyOrderSource({
        shop: connector.endpoint,
        credentials: credentials.data,
        ...services.shopify,
      }),
      markFailing,
    };
  }
  if (!services.fetcher) return { unavailable: 'not_configured' };
  return {
    source: ownApiOrderSource({
      endpoint: connector.endpoint,
      secret,
      fetcher: services.fetcher,
      allowHttp: services.allowHttpOrderApi === true,
    }),
    markFailing,
  };
}
