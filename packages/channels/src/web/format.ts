import { stripHtml } from '../telegram/format.js';

/**
 * Replies are stored once, in Telegram's HTML subset (escaped text plus <b>, <i>, <a>…), and
 * rendered per channel (ARCHITECTURE §18.1). The web shows plain text only — never HTML (T-35) —
 * so markup is dropped and a link keeps its address visible ("text: https://…"); the kit turns
 * http(s) addresses back into safe links.
 */
export function webTextFromHtml(html: string): string {
  const linked = html.replace(
    /<a\s+href="([^"]*)"\s*>([\s\S]*?)<\/a>/gi,
    (_match, href: string, text: string) =>
      text.trim() && text.trim() !== href ? `${text}: ${href}` : href,
  );
  return stripHtml(linked);
}

/** ChannelAdapter.render for the web: plain text, split to fit (rarely needed). */
export function renderWebText(html: string, maxLength = 4096): string[] {
  const text = webTextFromHtml(html).trim();
  if (text.length <= maxLength) return [text];
  const parts: string[] = [];
  for (let start = 0; start < text.length; start += maxLength) {
    parts.push(text.slice(start, start + maxLength));
  }
  return parts;
}
