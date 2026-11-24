import { parse as parseCsv } from 'csv-parse/sync';

/**
 * Spreadsheets from real shops (EC-E12): a byte-order mark, Excel's UTF-16 or Windows-1252
 * exports, `,` `;` or tab separators, quoted cells, and headers that say "Order No." in one
 * file and "Name" in the next. Turns them into a header and rows, and finds columns by
 * their usual names.
 */

export class CsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvError';
  }
}

/** UTF-8 (with or without a BOM), UTF-16 with a BOM, else Windows-1252 (old Excel). */
export function decodeSpreadsheet(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

export interface CsvTable {
  header: string[];
  rows: string[][];
}

export function readCsvTable(
  bytes: Buffer,
  limits: { maxBytes: number; maxRows: number },
): CsvTable {
  if (bytes.length > limits.maxBytes) {
    throw new CsvError(`The file is too big: the limit is ${limits.maxBytes / 1024 / 1024} MB.`);
  }
  const text = decodeSpreadsheet(bytes);
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  const delimiter = [',', ';', '\t'].sort(
    (a, b) => firstLine.split(b).length - firstLine.split(a).length,
  )[0]!;
  let rows: string[][];
  try {
    rows = parseCsv(text, {
      bom: true,
      delimiter,
      relax_column_count: true,
      skip_empty_lines: true,
      trim: true,
      to_line: limits.maxRows + 2,
    });
  } catch {
    throw new CsvError('This CSV could not be read. Check that every quote is closed.');
  }
  if (rows.length < 2) throw new CsvError('The CSV needs a header row and at least one row.');
  if (rows.length > limits.maxRows + 1) {
    throw new CsvError(`Too many rows: the limit is ${limits.maxRows.toLocaleString('en-IN')}.`);
  }
  return { header: rows[0]!, rows: rows.slice(1) };
}

const simplify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The index of each field's column: an explicit name from the owner first, else the first
 * header that matches one of the field's usual names.
 */
export function mapColumns<F extends string>(
  header: string[],
  synonyms: Record<F, readonly string[]>,
  explicit: Partial<Record<F, string>> = {},
): Partial<Record<F, number>> {
  const simple = header.map(simplify);
  const map: Partial<Record<F, number>> = {};
  for (const field of Object.keys(synonyms) as F[]) {
    const wanted = explicit[field];
    if (wanted !== undefined) {
      const index = simple.indexOf(simplify(wanted));
      if (index < 0) throw new CsvError(`There's no column "${wanted}" in this CSV.`);
      map[field] = index;
      continue;
    }
    const index = simple.findIndex((name) => synonyms[field].includes(name));
    if (index >= 0) map[field] = index;
  }
  return map;
}

/** "2026-11-28", "28/11/2026", "28-11-2026", "2026-11-20 14:03:11 +0530" → a Date. */
export function parseSheetDate(value: string): Date | undefined {
  const text = value.trim();
  if (!text) return undefined;
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  if (dmy) {
    const iso = `${dmy[3]}-${dmy[2]!.padStart(2, '0')}-${dmy[1]!.padStart(2, '0')}T00:00:00Z`;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  const shopify = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2}):?(\d{2})$/.exec(
    text,
  );
  const normalised = shopify ? `${shopify[1]}T${shopify[2]}${shopify[3]}:${shopify[4]}` : text;
  const date = new Date(
    /^\d{4}-\d{2}-\d{2}$/.test(normalised) ? `${normalised}T00:00:00Z` : normalised,
  );
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** "₹1,299.00", "Rs. 1299", "1299" → 129900 paise. Undefined when it isn't a price. */
export function parsePricePaise(value: string): number | undefined {
  const text = value
    .replace(/₹|rs\.?|inr/gi, '')
    .replace(/[\s,]/g, '')
    .trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return undefined;
  const [rupees = '0', paise = ''] = text.split('.');
  const total = Number(rupees) * 100 + Number(paise.padEnd(2, '0') || '0');
  return Number.isSafeInteger(total) ? total : undefined;
}

/** ₹1,299 or ₹1,299.50, Indian digit grouping. */
export const formatRupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: paise % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
