/**
 * WhatsApp formatting (ARCHITECTURE §18.2). WhatsApp shows `*bold*`, `_italic_`, `~strike~`,
 * code and `-` lists itself, but prints Markdown's `**bold**`, `# headings` and `[links](…)`
 * literally, so those are converted.
 *
 * Limits checked 24 Nov 2026: text.body takes at most 4,096 characters.
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/text-messages
 */

const MAX_TEXT_LENGTH = 4096;

const LINK = /!?\[([^\]\n]*)\]\(([^()\s]+)\)/g;
const HEADING = /^[ \t]{0,3}#{1,6}[ \t]+(\S.*?)(?:[ \t]+#+)?[ \t]*$/gm;
const BOLD = /\*\*(?=\S)(.+?)(?<=\S)\*\*/g;

export function toWhatsAppText(markdown: string): string {
  return (
    markdown
      .replace(LINK, (_whole, text: string, url: string) => {
        const label = text.trim();
        return !label || label === url ? url : `${label}: ${url}`;
      })
      // A heading's own ** would nest inside the bold we add.
      .replace(HEADING, (_whole, title: string) => `*${title.replace(/\*+/g, '').trim()}*`)
      .replace(BOLD, '*$1*')
  );
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** Cuts at `at`, or one earlier if `at` would split an emoji's surrogate pair. */
const safeIndex = (text: string, at: number) =>
  isHighSurrogate(text.charCodeAt(at - 1)) ? at - 1 : at;

/** The latest paragraph, line or word break that keeps the head within `limit`. */
function split(text: string, limit: number): [string, string] {
  let longestHead: [string, string] | undefined;
  for (const separator of ['\n\n', '\n', ' ']) {
    const at = text.lastIndexOf(separator, limit);
    if (at <= 0) continue;
    const parts: [string, string] = [
      text.slice(0, at).trimEnd(),
      text.slice(at + separator.length).trimStart(),
    ];
    if (parts[1].length <= limit) return parts;
    if (!longestHead || parts[0].length > longestHead[0].length) longestHead = parts;
  }
  if (longestHead) return longestHead;
  const at = safeIndex(text, limit);
  return [text.slice(0, at), text.slice(at)];
}

/** Last resort for replies longer than two messages: end on a word, with an ellipsis. */
function truncate(text: string, limit: number): string {
  const room = limit - 1;
  const space = text.lastIndexOf(' ', room);
  const at = space > room * 0.8 ? space : safeIndex(text, room);
  return `${text.slice(0, at).trimEnd()}…`;
}

/**
 * Splits a reply into at most 2 messages, preferring paragraph breaks. Each message is a paid
 * delivery, so a longer reply is cut short rather than sent as a third.
 * Lengths are UTF-16 units, which never undercount Meta's characters.
 */
export function splitWhatsAppText(text: string, limit: number = MAX_TEXT_LENGTH): string[] {
  const body = text.trim();
  if (!body) return [];
  if (body.length <= limit) return [body];
  const [head, tail] = split(body, limit);
  return [head, tail.length <= limit ? tail : truncate(tail, limit)];
}

/** Our Markdown reply → the WhatsApp messages to send (ChannelAdapter.render). */
export function renderWhatsAppText(markdown: string): string[] {
  return splitWhatsAppText(toWhatsAppText(markdown));
}

/**
 * A template's parameter as Meta takes it: one line — no line breaks or tabs, never more than
 * four spaces in a row (#100 otherwise) — and never empty. Cut to `limit` characters on a word.
 */
export function templateParameter(text: string, limit = 400): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return '-';
  if (line.length <= limit) return line;
  const space = line.lastIndexOf(' ', limit - 1);
  const at = space > limit * 0.8 ? space : safeIndex(line, limit - 1);
  return `${line.slice(0, at).trimEnd()}…`;
}
