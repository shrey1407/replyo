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

/** "Delete my data" (SECURITY.md §7.3): asks first, with a confirmation step. */
const DELETE = new Set([
  'delete my data',
  'erase my data',
  'delete my details',
  'mera data delete karo',
  'mera data hatao',
  'मेरा डेटा हटाओ',
  'मेरा डेटा डिलीट करो',
]);

/** The confirmation, where there are no buttons (WhatsApp). */
const DELETE_CONFIRM = new Set(['delete everything', 'sab kuch delete karo', 'सब कुछ हटाओ']);

const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function complianceIntent(
  text: string | undefined,
): 'stop' | 'start' | 'delete_my_data' | 'delete_confirm' | undefined {
  if (!text || text.length > 40) return undefined;
  const normalized = normalize(text);
  if (STOP.has(normalized)) return 'stop';
  if (START.has(normalized)) return 'start';
  if (DELETE.has(normalized)) return 'delete_my_data';
  if (DELETE_CONFIRM.has(normalized)) return 'delete_confirm';
  return undefined;
}
