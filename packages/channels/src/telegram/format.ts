/**
 * Telegram HTML (parse_mode = HTML). Everything we didn't write ourselves — business names,
 * customer names, AI text — is escaped, so "<", ">" and "&" can never break or inject
 * markup (EC-N27).
 */

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ESCAPES[char]!);
}

/**
 * Tagged template: html`<b>${name}</b>` escapes every interpolated value.
 *
 * Telegram keeps every newline and space, unlike a browser. That's why Prettier's
 * embedded formatting is off (.prettierrc.json): it re-wraps html`` templates as web HTML.
 */
export function html(strings: TemplateStringsArray, ...values: (string | number)[]): string {
  return strings.reduce(
    (out, part, i) => out + part + (i < values.length ? escapeHtml(String(values[i])) : ''),
    '',
  );
}

/** Plain-text fallback for when Telegram rejects our HTML ("can't parse entities"). */
export function stripHtml(markup: string): string {
  return markup
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}
