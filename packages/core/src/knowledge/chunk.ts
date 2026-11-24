import type { Section } from './extract.js';

/**
 * Cutting sections into searchable pieces (ARCHITECTURE §7): about 300–600 tokens each, split at
 * paragraphs, then sentences, then words, with a little overlap so a fact that straddles a cut
 * is still whole in one of the pieces. Q&A pairs are never split.
 */

export interface Chunk {
  titlePath: string;
  content: string;
  page?: number;
  url?: string;
  isFaq: boolean;
  tokenCount: number;
}

export interface ChunkOptions {
  /** ~4 characters per token: 2,000 characters ≈ 500 tokens. */
  maxChars?: number;
  overlapChars?: number;
}

/** A rough token count (English ≈ 4 characters per token); billing uses the provider's count. */
export const estimateTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));

/** Splits text into pieces of at most `max` characters at the gentlest boundary available. */
function split(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  // Paragraphs, then lines, then sentences (including Hindi's "।"), then words.
  for (const [boundary, joiner] of [
    [/\n{2,}/, '\n\n'],
    [/\n/, '\n'],
    [/(?<=[.!?।])\s+/, ' '],
    [/\s+/, ' '],
  ] as const) {
    const parts = text.split(boundary).filter((p) => p.trim());
    if (parts.length < 2) continue;
    const pieces: string[] = [];
    let current = '';
    for (const part of parts) {
      const joined = current ? `${current}${joiner}${part}` : part;
      if (joined.length <= max) {
        current = joined;
      } else {
        if (current) pieces.push(current);
        current = part;
      }
    }
    if (current) pieces.push(current);
    return pieces.flatMap((piece) => split(piece, max));
  }
  // One enormous word: cut it.
  const pieces: string[] = [];
  for (let i = 0; i < text.length; i += max) pieces.push(text.slice(i, i + max));
  return pieces;
}

/** The last `chars` characters of a piece, starting at a word. */
function tail(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const cut = text.slice(-chars);
  const space = cut.indexOf(' ');
  return space >= 0 ? cut.slice(space + 1) : cut;
}

export function chunkSections(sections: Section[], options: ChunkOptions = {}): Chunk[] {
  const maxChars = options.maxChars ?? 2_000;
  const overlapChars = options.overlapChars ?? 200;
  const chunks: Chunk[] = [];
  for (const section of sections) {
    const text = section.text.trim();
    if (!text) continue;
    const base = {
      titlePath: section.titlePath,
      isFaq: section.isFaq === true,
      ...(section.page !== undefined ? { page: section.page } : {}),
      ...(section.url ? { url: section.url } : {}),
    };
    if (section.isFaq) {
      chunks.push({ ...base, content: text.slice(0, 8_000), tokenCount: estimateTokens(text) });
      continue;
    }
    let previous = '';
    for (const piece of split(text, maxChars - overlapChars)) {
      const content = previous ? `${tail(previous, overlapChars)} ${piece}` : piece;
      chunks.push({ ...base, content, tokenCount: estimateTokens(content) });
      previous = piece;
    }
  }
  return chunks;
}

/** What gets embedded: the heading path gives a short piece its context. */
export const embeddingInput = (chunk: Pick<Chunk, 'titlePath' | 'content'>) =>
  (chunk.titlePath ? `${chunk.titlePath}\n\n${chunk.content}` : chunk.content).slice(0, 8_000);
