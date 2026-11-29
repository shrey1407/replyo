import { randomInt } from 'node:crypto';

/**
 * Booking references (docs/BOOKINGS.md §5): "BK-" and four characters people can read out on a
 * phone call and type back — no 0 or O, no 1 or I, which look and sound alike. 32 characters,
 * so about a million per account; the database keeps them unique per account, and a clash
 * (rare) just draws again.
 */

export const REFERENCE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const REFERENCE_PATTERN = /^BK-[2-9A-HJ-NP-Z]{4}$/;

/** A new random reference, e.g. "BK-7KQ2". */
export function newReference(): string {
  let code = '';
  for (let i = 0; i < 4; i += 1) code += REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)];
  return `BK-${code}`;
}

/**
 * A reference as people (or the AI) write it — "bk-7kq2", "BK 7KQ2", "7kq2" — in its one true
 * form, or undefined when it can't be one.
 */
export function normalizeReference(text: string): string | undefined {
  const cleaned = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const code = cleaned.length === 6 && cleaned.startsWith('BK') ? cleaned.slice(2) : cleaned;
  const reference = `BK-${code}`;
  return REFERENCE_PATTERN.test(reference) ? reference : undefined;
}
