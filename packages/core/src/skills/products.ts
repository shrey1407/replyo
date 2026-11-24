import { schema, withTenant, type Db } from '@replyo/db';
import { asc, sql } from 'drizzle-orm';
import { z } from 'zod';
import { keywordQuery } from '../knowledge/search.js';
import { CsvError, formatRupees, mapColumns, parsePricePaise, readCsvTable } from './csv-table.js';
import { defineCoreTool } from './tool.js';

const { products } = schema;

/**
 * The product catalog (D-013, D-084): rows from the owner's products CSV, prices in paise
 * (EC-E12). The `search_products` tool searches it by keywords and similar spelling, so a price
 * the AI quotes always comes from a row, never from text. The catalog belongs to the account,
 * shared by its customer-care bots.
 */

export const PRODUCT_CSV_LIMITS = { maxBytes: 10 * 1024 * 1024, maxRows: 20_000 } as const;

type ProductField = 'name' | 'sku' | 'price' | 'stock' | 'url' | 'description';

const PRODUCT_COLUMNS: Record<ProductField, readonly string[]> = {
  name: ['name', 'title', 'product', 'productname', 'itemname', 'item'],
  sku: ['sku', 'variantsku', 'code', 'productcode', 'itemcode', 'skucode'],
  price: [
    'price',
    'variantprice',
    'sellingprice',
    'saleprice',
    'mrp',
    'rate',
    'priceinr',
    'pricers',
  ],
  stock: [
    'stock',
    'instock',
    'quantity',
    'qty',
    'inventory',
    'variantinventoryqty',
    'inventoryquantity',
    'available',
  ],
  url: ['url', 'link', 'producturl', 'productlink', 'weblink'],
  description: ['description', 'details', 'bodyhtml', 'body', 'about'],
};

export interface ProductImportResult {
  imported: number;
  problems: { row: number; reason: string }[];
}

/** "12" → 12 left; "yes", "in stock" → in stock; "no", "sold out" → none. */
function readStock(text: string): { inStock: boolean; stock: number | null } | undefined {
  const value = text.trim().toLowerCase();
  if (!value) return { inStock: true, stock: null };
  if (/^\d+$/.test(value)) {
    const stock = Number(value);
    return Number.isSafeInteger(stock) ? { inStock: stock > 0, stock } : undefined;
  }
  if (/^(?:yes|y|true|in stock|available|instock)$/.test(value))
    return { inStock: true, stock: null };
  if (/^(?:no|n|false|out of stock|sold out|unavailable|0)$/.test(value)) {
    return { inStock: false, stock: null };
  }
  return undefined;
}

const plainText = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

type ProductRow = typeof products.$inferInsert;

export function parseProductCsv(
  bytes: Buffer,
  tenantId: string,
  columns: Partial<Record<ProductField, string>> = {},
): { rows: ProductRow[]; problems: ProductImportResult['problems'] } {
  const { header, rows } = readCsvTable(bytes, PRODUCT_CSV_LIMITS);
  const map = mapColumns(header, PRODUCT_COLUMNS, columns);
  if (map.name === undefined) throw new CsvError('No product-name column: name it "Name".');
  if (map.price === undefined) throw new CsvError('No price column: name it "Price".');
  const cell = (row: string[], field: ProductField) => {
    const index = map[field];
    return index === undefined ? '' : (row[index] ?? '').trim();
  };
  const problems: ProductImportResult['problems'] = [];
  const skus = new Set<string>();
  const out: ProductRow[] = [];
  rows.forEach((row, i) => {
    const rowNumber = i + 2;
    const name = cell(row, 'name').slice(0, 200);
    // A Shopify export has extra rows for images and variants: rows without a name are skipped.
    if (!name) {
      if (row.some((c) => c.trim())) problems.push({ row: rowNumber, reason: 'no product name' });
      return;
    }
    const pricePaise = parsePricePaise(cell(row, 'price'));
    if (pricePaise === undefined) {
      problems.push({
        row: rowNumber,
        reason: `the price "${cell(row, 'price').slice(0, 20)}" is not a price`,
      });
      return;
    }
    const sku = cell(row, 'sku').slice(0, 64) || null;
    if (sku) {
      if (skus.has(sku.toLowerCase())) {
        problems.push({ row: rowNumber, reason: `duplicate SKU ${sku}: the first row was kept` });
        return;
      }
      skus.add(sku.toLowerCase());
    }
    const stock = readStock(cell(row, 'stock'));
    if (!stock)
      problems.push({ row: rowNumber, reason: 'the stock is unclear: counted as in stock' });
    const url = cell(row, 'url');
    const urlOk = /^https?:\/\/\S+$/i.test(url) && url.length <= 2000;
    if (url && !urlOk) problems.push({ row: rowNumber, reason: 'the link is not a web address' });
    const description = plainText(cell(row, 'description')).slice(0, 2000) || null;
    out.push({
      tenantId,
      name,
      sku,
      pricePaise,
      inStock: stock?.inStock ?? true,
      stock: stock?.stock ?? null,
      url: urlOk ? url : null,
      description,
    });
  });
  return { rows: out, problems };
}

/** Replaces the account's catalog with this CSV's products, in one transaction. */
export async function importProductCsv(
  db: Db,
  tenantId: string,
  bytes: Buffer,
  columns?: Partial<Record<ProductField, string>>,
): Promise<ProductImportResult> {
  const { rows, problems } = parseProductCsv(bytes, tenantId, columns);
  if (rows.length === 0) throw new CsvError('No usable products in this CSV.');
  await withTenant(db, tenantId, async (tx) => {
    await tx.delete(products);
    for (let i = 0; i < rows.length; i += 1_000) {
      await tx.insert(products).values(rows.slice(i, i + 1_000));
    }
  });
  return { imported: rows.length, problems };
}

export interface ProductMatch {
  name: string;
  sku: string | null;
  pricePaise: number;
  inStock: boolean;
  stock: number | null;
  url: string | null;
}

/**
 * Keywords and near spellings ("kurtha" finds "kurta", pg_trgm's word similarity); an exact SKU
 * first, then what's in stock; at most 5.
 */
export async function searchProducts(
  db: Db,
  tenantId: string,
  query: { text: string; maxPricePaise?: number; limit?: number },
): Promise<ProductMatch[]> {
  const terms = keywordQuery(query.text);
  const text = query.text.trim().slice(0, 100);
  const rows = await withTenant(db, tenantId, (tx) =>
    tx.execute<{
      name: string;
      sku: string | null;
      price_paise: string | number;
      in_stock: boolean;
      stock: number | null;
      url: string | null;
    }>(sql`
      SELECT name, sku, price_paise, in_stock, stock, url
        FROM ${products}
       WHERE (${terms}::text IS NOT NULL AND search @@ to_tsquery('simple', ${terms ?? ''})
              OR word_similarity(${text}, name) >= 0.5
              OR lower(sku) = lower(${text}))
         AND (${query.maxPricePaise ?? null}::bigint IS NULL OR price_paise <= ${query.maxPricePaise ?? null}::bigint)
       ORDER BY coalesce(lower(sku) = lower(${text}), false) DESC,
                in_stock DESC,
                (CASE WHEN ${terms}::text IS NULL THEN 0
                      ELSE ts_rank(search, to_tsquery('simple', ${terms ?? ''})) END)
                  + word_similarity(${text}, name) DESC,
                price_paise
       LIMIT ${query.limit ?? 5}`),
  );
  return rows.rows.map((row) => ({
    name: row.name,
    sku: row.sku,
    pricePaise: Number(row.price_paise),
    inStock: row.in_stock,
    stock: row.stock,
    url: row.url,
  }));
}

/** The account's catalog by name (the command line, until the dashboard). */
export function listProducts(db: Db, tenantId: string, limit = 50): Promise<ProductMatch[]> {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select({
        name: products.name,
        sku: products.sku,
        pricePaise: products.pricePaise,
        inStock: products.inStock,
        stock: products.stock,
        url: products.url,
      })
      .from(products)
      .orderBy(asc(products.name))
      .limit(limit),
  );
}

export const searchProductsTool = defineCoreTool({
  name: 'search_products',
  description:
    'Searches the product catalog: names, prices (₹), stock and links. Use it for any question ' +
    'about products, prices or availability. Pass a short query ("blue cotton kurta"), and ' +
    'max_price in rupees when they give a budget.',
  input: z.object({
    query: z.string().trim().min(1).max(100),
    max_price: z.number().positive().max(10_000_000).optional(),
  }),
  skills: ['orders'],
  available: (settings) => settings.hasProducts === true,
  run: async (input, ctx) => {
    const matches = await searchProducts(ctx.db, ctx.tenantId, {
      text: input.query,
      ...(input.max_price ? { maxPricePaise: Math.round(input.max_price * 100) } : {}),
    });
    if (matches.length === 0) {
      return {
        products: [],
        details: 'Nothing in the catalog matches. Never invent a product or price.',
      };
    }
    return {
      products: matches.map((p) => ({
        name: p.name,
        price: formatRupees(p.pricePaise),
        in_stock: p.inStock,
        ...(p.stock !== null && p.inStock ? { left: p.stock } : {}),
        ...(p.url ? { link: p.url } : {}),
        ...(p.sku ? { sku: p.sku } : {}),
      })),
    };
  },
});
