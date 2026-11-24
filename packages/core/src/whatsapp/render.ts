import { telegram } from '@replyo/channels';

/**
 * Our replies are stored in one format, Telegram's HTML subset (escaped text plus <b>, <i>,
 * <s>, <a>, <code>), and turned into each app's format at send time — the adapter's "render"
 * step (ARCHITECTURE §18.1). WhatsApp has its own markup: *bold*, _italic_, ~strike~.
 */
export function htmlToWhatsApp(html: string): string {
  const marked = html
    .replace(/<\/?(?:b|strong)>/gi, '*')
    .replace(/<\/?(?:i|em)>/gi, '_')
    .replace(/<\/?(?:s|strike|del)>/gi, '~')
    .replace(/<\/?code>/gi, '`')
    // A link keeps its address visible: "text: https://…" (ARCHITECTURE §6 step 8).
    .replace(/<a\s+href="([^"]*)"\s*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) =>
      text.trim() && text.trim() !== href ? `${text}: ${href}` : href,
    );
  return telegram.stripHtml(marked);
}
