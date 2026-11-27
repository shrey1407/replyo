/**
 * The tiny message format between the host page's loader and the bubble's iframe (T-37). Each
 * side checks where a message came from before reading it, and only these shapes are accepted.
 */
export type ToFrame =
  { type: 'replyo:identify'; token: string | null } | { type: 'replyo:visible'; open: boolean };

/** ready: the chat is listening, and waits for the page's identify before it starts. */
export type ToHost = { type: 'replyo:close' } | { type: 'replyo:reply' } | { type: 'replyo:ready' };

const TYPES = new Set([
  'replyo:identify',
  'replyo:visible',
  'replyo:close',
  'replyo:reply',
  'replyo:ready',
]);

export function readMessage<T extends { type: string }>(data: unknown): T | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const type = (data as { type?: unknown }).type;
  return typeof type === 'string' && TYPES.has(type) ? (data as T) : undefined;
}
