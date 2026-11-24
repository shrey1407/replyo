/**
 * Compliance keywords, handled by code, never by the AI (D-016). Only a whole message counts:
 * "my tracking stopped working" is not an opt-out (EC-J02). Case, punctuation and emoji
 * are ignored.
 */

const STOP = new Set([
  'stop',
  'stop all',
  'unsubscribe',
  'opt out',
  'optout',
  'band karo',
  'bandh karo',
  'बंद करो',
  'बंद',
]);

const START = new Set([
  'start',
  'unstop',
  'resume',
  'shuru karo',
  'chalu karo',
  'शुरू करो',
  'चालू करो',
]);

const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function complianceIntent(text: string | undefined): 'stop' | 'start' | undefined {
  if (!text || text.length > 40) return undefined;
  const normalized = normalize(text);
  if (STOP.has(normalized)) return 'stop';
  if (START.has(normalized)) return 'start';
  return undefined;
}
