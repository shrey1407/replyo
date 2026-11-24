/**
 * PostgreSQL's jsonb can't store the NUL character (\u0000). A message containing one would
 * fail to save, the webhook would get a 500, and the app would retry it for days (Meta: 7).
 * NULs carry no meaning in a chat message, so they are dropped before saving.
 */
export function stripNul(value: unknown): unknown {
  if (typeof value === 'string')
    return value.includes('\u0000') ? value.replaceAll('\u0000', '') : value;
  if (Array.isArray(value)) return value.map(stripNul);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        stripNul(key) as string,
        stripNul(item),
      ]),
    );
  }
  return value;
}
