import { Readability } from '@mozilla/readability';
import { parse as parseCsv } from 'csv-parse/sync';
import { parseHTML } from 'linkedom';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';
import { docxTextParts, DocxRefusedError } from './docx-zip.js';

/**
 * Turning content into text with its structure kept (ARCHITECTURE §7): each section knows the
 * headings above it ("Returns policy › Refund timeline"), and its page or URL, so answers can
 * point back to where they came from. Every failure is a message an owner can act on (EC-E08 –
 * EC-E12).
 */

export interface Section {
  /** Headings above this text, joined with " › ". */
  titlePath: string;
  text: string;
  page?: number;
  url?: string;
  /** A Q&A pair: one piece, never split, ranked a little higher (D-013). */
  isFaq?: boolean;
  /** A PDF page whose text came out garbled (EC-E09): left out of the bot's content. */
  unreadable?: boolean;
}

/**
 * Text whose font hid the real letters (EC-E09) — common with older Hindi fonts: private-use
 * symbols, "�" and control characters instead of words.
 */
export function looksGarbled(text: string): boolean {
  const chars = [...text.replace(/\s+/g, '')];
  if (chars.length < 20) return false;
  const odd = chars.filter((c) => /[\p{Co}\p{Cc}\uFFFD]/u.test(c)).length;
  return odd / chars.length > 0.1;
}

export const GARBLED_PDF_MESSAGE =
  "This PDF's text comes out garbled: its fonts hide the real letters (common with older Hindi fonts). Save it again as a PDF with Unicode fonts, or paste the text instead.";

/** A problem with the content itself; the message is shown to the owner. */
export class ExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractError';
  }
}

export type FileKind = 'pdf' | 'docx' | 'csv' | 'markdown' | 'text';

export const FILE_LIMITS = { maxBytes: 20 * 1024 * 1024, maxPdfPages: 200 } as const;

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

/** What a file really is — by its bytes, not its name (EC-E11). */
export function detectFileType(bytes: Buffer, fileName: string): FileKind {
  if (bytes.length === 0) throw new ExtractError('The file is empty.');
  if (bytes.length > FILE_LIMITS.maxBytes) throw new ExtractError('Files can be at most 20 MB.');
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return 'docx';
  if (bytes.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
    throw new ExtractError('Old Word (.doc) files are not supported: save it as .docx or PDF.');
  }
  decodeUtf8(bytes); // anything else must be text
  const name = fileName.toLowerCase();
  if (name.endsWith('.csv')) return 'csv';
  if (name.endsWith('.md') || name.endsWith('.markdown')) return 'markdown';
  return 'text';
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new ExtractError(
      'This file type is not supported. Upload a PDF, a Word (.docx) file, or text, Markdown or CSV saved as UTF-8.',
    );
  }
}

/**
 * "## Refunds ##" → level 2, "Refunds". A scan, not a pattern: the regular expression used
 * before took minutes on one long line with a run of spaces in it, freezing the worker.
 */
function markdownHeading(line: string): { level: number; title: string } | undefined {
  let level = 0;
  while (level <= 6 && line[level] === '#') level += 1;
  if (level < 1 || level > 6 || !/\s/.test(line.charAt(level))) return undefined;
  const text = line.slice(level).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1; // closing "#"s
  return { level, title: text.slice(0, end).trim() };
}

/** Plain text or Markdown: "#" headings start new sections. */
export function textToSections(text: string, title: string): Section[] {
  const sections: Section[] = [];
  const headings: string[] = [];
  let lines: string[] = [];
  const flush = () => {
    const body = lines.join('\n').trim();
    if (body)
      sections.push({ titlePath: [title, ...headings].filter(Boolean).join(' › '), text: body });
    lines = [];
  };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = markdownHeading(line);
    if (heading) {
      flush();
      headings.splice(heading.level - 1);
      headings[heading.level - 1] = heading.title;
      continue;
    }
    lines.push(line);
  }
  flush();
  return sections;
}

/** Block-level elements: their text is a unit of its own. Inline ones (b, a, span) are not. */
const BLOCK_TAGS = new Set([
  'p',
  'li',
  'pre',
  'blockquote',
  'td',
  'th',
  'dd',
  'dt',
  'figcaption',
  'summary',
  'address',
  'caption',
  'div',
  'section',
  'article',
  'main',
  'aside',
  'header',
  'footer',
  'ul',
  'ol',
  'dl',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'details',
  'figure',
  'center',
  'body',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);
const SKIP = new Set([
  'script',
  'style',
  'noscript',
  'nav',
  'form',
  'svg',
  'iframe',
  'template',
  'button',
]);

interface DomNode {
  nodeType: number;
  tagName?: string;
  textContent: string | null;
  childNodes: ArrayLike<DomNode>;
}

/** The little of the DOM used here; linkedom's own types assume the browser's DOM library. */
interface DomDocument {
  body: (DomNode & { innerHTML: string }) | null;
  querySelector(selector: string): DomNode | null;
  querySelectorAll(selector: string): ArrayLike<{ getAttribute(name: string): string | null }>;
}

const parseDocument = (html: string) =>
  (parseHTML(html) as unknown as { document: DomDocument }).document;

const tagOf = (node: DomNode) => node.tagName?.toLowerCase() ?? '';
const hasBlockChild = (node: DomNode): boolean =>
  Array.from(node.childNodes).some((c) => c.nodeType === 1 && BLOCK_TAGS.has(tagOf(c)));

/** HTML (a web page's main content, or a Word file) → sections under their headings. */
export function htmlToSections(html: string, title: string, url?: string): Section[] {
  // A line break is a space between words, not nothing.
  const document = parseDocument(
    `<!doctype html><html><body>${html.replace(/<br\s*\/?>/gi, '\n')}</body></html>`,
  );
  const sections: Section[] = [];
  const headings: string[] = [];
  const emit = (text: string) => {
    const clean = collapse(text);
    if (!clean) return;
    const titlePath = [title, ...headings].filter(Boolean).join(' › ');
    const last = sections.at(-1);
    // Paragraphs under the same heading belong together; the chunker splits long ones later.
    if (last && last.titlePath === titlePath) last.text += `\n${clean}`;
    else sections.push({ titlePath, text: clean, ...(url ? { url } : {}) });
  };
  const walk = (node: DomNode) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        emit(child.textContent ?? ''); // text directly beside blocks
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = tagOf(child);
      if (SKIP.has(tag)) continue;
      const level = /^h([1-6])$/.exec(tag);
      if (level) {
        const depth = Number(level[1]) - 1;
        headings.splice(depth);
        headings[depth] = collapse(child.textContent ?? '');
      } else if (hasBlockChild(child)) {
        walk(child);
      } else {
        emit(child.textContent ?? ''); // a leaf: its text, inline elements and all, is one unit
      }
    }
  };
  if (document.body) walk(document.body);
  return sections;
}

export interface ExtractedPage {
  title: string;
  sections: Section[];
  /** Absolute links on the page, for the crawler. */
  links: string[];
}

/** A web page → its main content (Readability, the engine behind Firefox's reader view). */
export function extractHtml(html: string, url: string): ExtractedPage {
  const document = parseDocument(html);
  const links: string[] = [];
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    try {
      links.push(new URL(a.getAttribute('href') ?? '', url).toString());
    } catch {
      // not a link we can follow
    }
  }
  const pageTitle = collapse(document.querySelector('title')?.textContent ?? '') || url;
  // Readability changes the document, so links are collected first.
  const article = new Readability(document).parse();
  const content = article?.content ?? document.body?.innerHTML ?? '';
  const title = collapse(article?.title ?? '') || pageTitle;
  return { title, sections: htmlToSections(content, title, url), links };
}

async function pdfToSections(bytes: Buffer, title: string): Promise<Section[]> {
  let pages: string[];
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    if (pdf.numPages > FILE_LIMITS.maxPdfPages) {
      throw new ExtractError(`PDFs can have at most ${FILE_LIMITS.maxPdfPages} pages.`);
    }
    ({ text: pages } = await extractText(pdf, { mergePages: false }));
  } catch (err) {
    if (err instanceof ExtractError) throw err;
    if ((err as { name?: string }).name === 'PasswordException') {
      throw new ExtractError('This PDF is password-protected. Upload a copy without a password.');
    }
    throw new ExtractError('This PDF could not be read. It may be damaged.');
  }
  const sections: Section[] = pages
    .map((text, i) => ({
      titlePath: title,
      text: text.trim(),
      page: i + 1,
      ...(looksGarbled(text) ? { unreadable: true } : {}),
    }))
    .filter((s) => s.text.length > 0);
  if (sections.length === 0) {
    throw new ExtractError(
      'This PDF has no text in it — it may be scanned pages. Upload a PDF with selectable text.',
    );
  }
  return sections;
}

const DOCX_DAMAGED = 'This Word file could not be read. It may be damaged.';
const DOCX_TOO_BIG_MESSAGE =
  'This Word file unpacks to more than we can read safely. Split it into smaller files, or save it as a PDF.';

/** Pictures aren't read at all: they hold no text, and unpacking them only costs memory. */
const skipPictures = mammoth.images.imgElement(() => Promise.resolve({ src: '' }));

async function docxToSections(bytes: Buffer, title: string): Promise<Section[]> {
  let textParts: Buffer;
  try {
    textParts = await docxTextParts(bytes); // a ZIP bomb stops here (T-08)
  } catch (err) {
    const tooBig = err instanceof DocxRefusedError && err.problem === 'too_big';
    throw new ExtractError(tooBig ? DOCX_TOO_BIG_MESSAGE : DOCX_DAMAGED);
  }
  try {
    const { value } = await mammoth.convertToHtml(
      { buffer: textParts },
      { convertImage: skipPictures },
    );
    return htmlToSections(value, title);
  } catch {
    throw new ExtractError(DOCX_DAMAGED);
  }
}

/**
 * A CSV with question and answer columns becomes Q&A pairs; any other CSV becomes one line per
 * row ("Name: …; Price: …"). Excel's habits are handled: a BOM, ";" separators, quotes (EC-E12).
 */
export function csvToSections(text: string, title: string): Section[] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = [',', ';', '\t'].sort(
    (a, b) => firstLine.split(b).length - firstLine.split(a).length,
  )[0];
  let rows: string[][];
  try {
    rows = parseCsv(text, {
      bom: true,
      delimiter,
      relax_column_count: true,
      skip_empty_lines: true,
      trim: true,
    });
  } catch {
    throw new ExtractError('This CSV could not be read. Check that every quote is closed.');
  }
  if (rows.length < 2) throw new ExtractError('The CSV needs a header row and at least one row.');
  const header = rows[0]!.map((h) => h.toLowerCase());
  const q = header.findIndex((h) => /^(q|question|questions|sawal)$/.test(h));
  const a = header.findIndex((h) => /^(a|answer|answers|jawab)$/.test(h));
  if (q >= 0 && a >= 0) {
    return rows
      .slice(1)
      .filter((r) => r[q] && r[a])
      .map((r) => faqSection(r[q]!, r[a]!, title));
  }
  return [
    {
      titlePath: title,
      text: rows
        .slice(1)
        .map((r) =>
          r
            .map((cell, i) => (cell ? `${rows[0]![i] ?? `Column ${i + 1}`}: ${cell}` : ''))
            .filter(Boolean)
            .join('; '),
        )
        .filter(Boolean)
        .join('\n'),
    },
  ];
}

export const faqSection = (question: string, answer: string, title = 'Q&A'): Section => ({
  titlePath: title,
  text: `Q: ${collapse(question)}\nA: ${answer.trim()}`,
  isFaq: true,
});

/** Any supported file → sections. */
export async function extractFile(bytes: Buffer, fileName: string): Promise<Section[]> {
  const title = fileName.replace(/\.[^.]+$/, '');
  const kind = detectFileType(bytes, fileName);
  switch (kind) {
    case 'pdf':
      return pdfToSections(bytes, title);
    case 'docx':
      return docxToSections(bytes, title);
    case 'csv':
      return csvToSections(decodeUtf8(bytes), title);
    case 'markdown':
    case 'text':
      return textToSections(decodeUtf8(bytes).replace(/^\uFEFF/, ''), title);
  }
}
