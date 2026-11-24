import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, desc, eq, gte, isNull, or, sql } from 'drizzle-orm';
import type { VerifiedIdentity } from '../../identity.js';
import { normalizeEmail, normalizePhone } from '../contact-details.js';
import { CsvError, mapColumns, parseSheetDate, readCsvTable } from '../csv-table.js';
import {
  emailHash,
  orderNumberKeys,
  phoneHash,
  stateFromText,
  type OrderRecord,
  type OrderSource,
} from './model.js';

const { importedOrders, orderConnectors } = schema;

/**
 * The order CSV (ARCHITECTURE §7: 10 MB, 100,000 rows): the owner's export, read into
 * `imported_orders`, replacing the previous upload in one transaction. Private: never embedded
 * (D-013), and the customer kept only as keyed hashes of their phone and email (D-083). A
 * Shopify export works as is: one row per line item, merged into one order.
 */

export const ORDER_CSV_LIMITS = { maxBytes: 10 * 1024 * 1024, maxRows: 100_000 } as const;

type OrderField =
  | 'number'
  | 'phone'
  | 'email'
  | 'status'
  | 'payment'
  | 'trackingUrl'
  | 'trackingNumber'
  | 'carrier'
  | 'eta'
  | 'item'
  | 'placedAt';

/** Usual header names, letters and digits only, lower-case. */
const ORDER_COLUMNS: Record<OrderField, readonly string[]> = {
  number: ['order', 'ordernumber', 'orderno', 'orderid', 'name', 'id'],
  phone: [
    'phone',
    'mobile',
    'phonenumber',
    'mobilenumber',
    'mobileno',
    'customerphone',
    'shippingphone',
    'billingphone',
    'whatsapp',
    'contact',
  ],
  email: ['email', 'emailaddress', 'customeremail', 'emailid'],
  status: ['status', 'orderstatus', 'fulfillmentstatus', 'deliverystatus', 'shipmentstatus'],
  payment: ['financialstatus', 'paymentstatus', 'payment', 'paymentmethod', 'paymentmode'],
  trackingUrl: ['trackingurl', 'trackinglink', 'tracking', 'trackurl'],
  trackingNumber: ['trackingnumber', 'awb', 'awbnumber', 'awbno', 'trackingno', 'trackingid'],
  carrier: ['carrier', 'courier', 'courierpartner', 'shippingcompany', 'trackingcompany'],
  eta: [
    'eta',
    'expecteddelivery',
    'estimateddelivery',
    'deliverydate',
    'edd',
    'expecteddeliverydate',
  ],
  item: ['items', 'item', 'product', 'products', 'lineitemname', 'productname', 'itemname'],
  placedAt: ['date', 'orderdate', 'createdat', 'placedat', 'placedon', 'orderedon'],
};

export interface OrderImportResult {
  imported: number;
  /** Row numbers as the spreadsheet shows them (the header is row 1), and why. */
  problems: { row: number; reason: string }[];
}

interface Draft {
  displayNumber: string;
  key: string;
  digits?: string;
  phone?: string;
  email?: string;
  statusParts: string[];
  trackingUrl?: string;
  trackingNumber?: string;
  carrier?: string;
  eta?: string;
  items: string[];
  placedAt?: Date;
  firstRow: number;
}

/** Reads an order CSV. Throws CsvError for a file that can't be used at all. */
export function parseOrderCsv(
  bytes: Buffer,
  columns: Partial<Record<OrderField, string>> = {},
): { orders: Draft[]; problems: OrderImportResult['problems'] } {
  const { header, rows } = readCsvTable(bytes, ORDER_CSV_LIMITS);
  const map = mapColumns(header, ORDER_COLUMNS, columns);
  if (map.number === undefined) {
    throw new CsvError('No order-number column: name it "Order number", or pick it with --column.');
  }
  if (map.phone === undefined && map.email === undefined) {
    throw new CsvError(
      'No phone or email column: orders can only be matched to a customer by one.',
    );
  }
  if (map.status === undefined) throw new CsvError('No status column: name it "Status".');
  const cell = (row: string[], field: OrderField) => {
    const index = map[field];
    return index === undefined ? '' : (row[index] ?? '').trim();
  };

  const orders = new Map<string, Draft>();
  const problems: OrderImportResult['problems'] = [];
  rows.forEach((row, i) => {
    const rowNumber = i + 2;
    const typed = cell(row, 'number');
    const keys = typed ? orderNumberKeys(typed) : undefined;
    if (!keys) {
      problems.push({ row: rowNumber, reason: 'no order number' });
      return;
    }
    let draft = orders.get(keys.key);
    if (!draft) {
      draft = {
        displayNumber: typed.slice(0, 64),
        key: keys.key,
        ...(keys.digits ? { digits: keys.digits.slice(0, 64) } : {}),
        statusParts: [],
        items: [],
        firstRow: rowNumber,
      };
      orders.set(keys.key, draft);
    }
    // A Shopify export repeats the order on every line item: the first value wins.
    const phoneText = cell(row, 'phone');
    if (phoneText && !draft.phone) {
      const phone = normalizePhone(phoneText);
      if (phone) draft.phone = phone;
      else problems.push({ row: rowNumber, reason: 'the phone number is not a phone number' });
    }
    const emailText = cell(row, 'email');
    if (emailText && !draft.email) {
      const email = normalizeEmail(emailText);
      if (email) draft.email = email;
      else problems.push({ row: rowNumber, reason: 'the email is not an email address' });
    }
    for (const part of [cell(row, 'status'), cell(row, 'payment')]) {
      if (part && !draft.statusParts.includes(part)) draft.statusParts.push(part.slice(0, 64));
    }
    const url = cell(row, 'trackingUrl');
    if (url && !draft.trackingUrl) {
      if (/^https?:\/\/\S+$/i.test(url) && url.length <= 2000) draft.trackingUrl = url;
      else problems.push({ row: rowNumber, reason: 'the tracking link is not a web address' });
    }
    draft.trackingNumber ||= cell(row, 'trackingNumber').slice(0, 64) || undefined;
    draft.carrier ||= cell(row, 'carrier').slice(0, 64) || undefined;
    const eta = cell(row, 'eta');
    if (eta && !draft.eta) {
      const date = parseSheetDate(eta);
      if (date) draft.eta = date.toISOString().slice(0, 10);
      else problems.push({ row: rowNumber, reason: 'the delivery date is not a date' });
    }
    const item = cell(row, 'item');
    if (item && draft.items.length < 20) draft.items.push(item.slice(0, 200));
    const placed = cell(row, 'placedAt');
    if (placed && !draft.placedAt) draft.placedAt = parseSheetDate(placed);
  });

  const usable: Draft[] = [];
  for (const draft of orders.values()) {
    if (!draft.phone && !draft.email) {
      problems.push({
        row: draft.firstRow,
        reason: 'no phone or email, so no customer could find it',
      });
    } else if (draft.statusParts.length === 0) {
      problems.push({ row: draft.firstRow, reason: 'no status' });
    } else {
      usable.push(draft);
    }
  }
  return { orders: usable, problems };
}

/** The account's order source, created as "csv" if it has none. Refuses to replace another. */
async function useCsvSource(tx: TenantTx, tenantId: string) {
  const [current] = await tx.select().from(orderConnectors);
  if (current && current.kind !== 'csv') {
    throw new CsvError(
      `This account reads its orders from ${current.kind === 'api' ? 'its own API' : 'Shopify'}. ` +
        'Switch to a CSV first with: orders:connect <handle> --csv',
    );
  }
  if (!current) await tx.insert(orderConnectors).values({ tenantId, kind: 'csv' });
}

/** Replaces the account's imported orders with this CSV's, in one transaction. */
export async function importOrderCsv(
  db: Db,
  tenantId: string,
  bytes: Buffer,
  options: { pepper: string; columns?: Partial<Record<OrderField, string>> },
): Promise<OrderImportResult> {
  const { orders, problems } = parseOrderCsv(bytes, options.columns);
  if (orders.length === 0) throw new CsvError('No usable orders in this CSV.');
  await withTenant(db, tenantId, async (tx) => {
    await useCsvSource(tx, tenantId);
    await tx.delete(importedOrders);
    for (let i = 0; i < orders.length; i += 1_000) {
      await tx.insert(importedOrders).values(
        orders.slice(i, i + 1_000).map((order) => ({
          tenantId,
          displayNumber: order.displayNumber,
          orderKey: order.key,
          orderDigits: order.digits ?? null,
          phoneHash: order.phone ? phoneHash(options.pepper, order.phone) : null,
          emailHash: order.email ? emailHash(options.pepper, order.email) : null,
          status: order.statusParts.join(', ').slice(0, 64),
          trackingUrl: order.trackingUrl ?? null,
          trackingNumber: order.trackingNumber ?? null,
          carrier: order.carrier ?? null,
          eta: order.eta ?? null,
          items: order.items,
          placedAt: order.placedAt ?? null,
        })),
      );
    }
  });
  return { imported: orders.length, problems };
}

type ImportedOrder = typeof importedOrders.$inferSelect;

function recordOf(row: ImportedOrder): OrderRecord {
  const { state, payment } = stateFromText(row.status);
  return {
    number: row.displayNumber,
    state,
    payment,
    rawStatus: row.status,
    owner: {
      ...(row.phoneHash ? { phoneHashes: [row.phoneHash] } : {}),
      ...(row.emailHash ? { emailHashes: [row.emailHash] } : {}),
    },
    items: row.items.map((name) => ({ name })),
    ...(row.trackingUrl ? { trackingUrl: row.trackingUrl } : {}),
    ...(row.trackingNumber ? { trackingNumber: row.trackingNumber } : {}),
    ...(row.carrier ? { carrier: row.carrier } : {}),
    ...(row.eta ? { eta: row.eta } : {}),
    ...(row.placedAt ? { placedAt: row.placedAt } : {}),
  };
}

/** Orders from the last CSV upload, in the database. */
export function csvOrderSource(db: Db, tenantId: string, pepper: string): OrderSource {
  return {
    find: async (number) => {
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(importedOrders)
          .where(
            or(
              eq(importedOrders.orderKey, number.key),
              number.digits ? eq(importedOrders.orderDigits, number.digits) : sql`false`,
            ),
          )
          .limit(10),
      );
      return rows.map(recordOf);
    },
    recent: async (identity: VerifiedIdentity, since: Date) => {
      const matches = [
        ...(identity.phoneE164
          ? [eq(importedOrders.phoneHash, phoneHash(pepper, identity.phoneE164))]
          : []),
        ...(identity.email
          ? [eq(importedOrders.emailHash, emailHash(pepper, identity.email))]
          : []),
      ];
      if (matches.length === 0) return [];
      const rows = await withTenant(db, tenantId, (tx) =>
        tx
          .select()
          .from(importedOrders)
          .where(
            and(
              or(...matches),
              or(isNull(importedOrders.placedAt), gte(importedOrders.placedAt, since)),
            ),
          )
          .orderBy(sql`${importedOrders.placedAt} DESC NULLS LAST`, desc(importedOrders.importedAt))
          .limit(10),
      );
      return rows.map(recordOf);
    },
  };
}
