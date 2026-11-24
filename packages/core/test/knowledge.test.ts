/**
 * Reading content (ARCHITECTURE §7): extraction keeps the structure, every failure has a message
 * an owner can act on (EC-E08 – EC-E12), and the chunker keeps facts whole.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  chunkSections,
  csvToSections,
  detectFileType,
  ExtractError,
  extractFile,
  extractHtml,
  htmlToSections,
  looksGarbled,
  parseRobots,
  textToSections,
} from '../src/index.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../test/fixtures/knowledge/${name}`, import.meta.url));

const failure = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (err: unknown) => err as Error,
  );

describe('text and Markdown', () => {
  it('starts a section at each heading, keeping the path', () => {
    const sections = textToSections(
      'Welcome!\n\n# Returns\nWithin 7 days.\n## Refunds\nIn 5 days.\n# Delivery\n3-5 days.',
      'Policies',
    );
    expect(sections).toEqual([
      { titlePath: 'Policies', text: 'Welcome!' },
      { titlePath: 'Policies › Returns', text: 'Within 7 days.' },
      { titlePath: 'Policies › Returns › Refunds', text: 'In 5 days.' },
      { titlePath: 'Policies › Delivery', text: '3-5 days.' },
    ]);
  });
});

describe('HTML', () => {
  it('keeps words apart across blocks and line breaks, and groups paragraphs under headings', () => {
    const sections = htmlToSections(
      '<h2>Hours</h2><div><div>Mon to Sat</div><div>9 am to 7 pm</div></div><p>Closed<br>on Sunday <b>and</b> holidays</p><h2>Fees</h2><ul><li>Visit: Rs 500</li><li>Follow-up: free</li></ul><script>alert(1)</script>',
      'Clinic',
    );
    expect(sections).toEqual([
      {
        titlePath: 'Clinic › Hours',
        text: 'Mon to Sat\n9 am to 7 pm\nClosed on Sunday and holidays',
      },
      { titlePath: 'Clinic › Fees', text: 'Visit: Rs 500\nFollow-up: free' },
    ]);
  });

  it("reads a page's main content and its links", () => {
    const html = `<!doctype html><html><head><title>Kurta Corner — Returns</title></head><body>
      <nav><a href="/">Home</a><a href="/shipping">Shipping</a></nav>
      <article><h1>Returns policy</h1>
        <p>You can return any kurta within 7 days of delivery, unworn and with tags, and we pick it up from your door at no cost.</p>
        <p>Refunds reach your account in 5 to 7 working days after we receive the item back at our warehouse in Jaipur.</p>
      </article></body></html>`;
    const page = extractHtml(html, 'https://kurtacorner.example/returns');
    expect(page.links).toContain('https://kurtacorner.example/shipping');
    expect(page.sections.map((s) => s.text).join(' ')).toContain('within 7 days of delivery');
    expect(page.sections.every((s) => s.url === 'https://kurtacorner.example/returns')).toBe(true);
    expect(page.sections.map((s) => s.text).join(' ')).not.toContain('Home');
  });
});

describe('files', () => {
  it('knows a file by its bytes, not its name (EC-E11)', () => {
    expect(detectFileType(fixture('clinic.pdf'), 'notes.txt')).toBe('pdf');
    expect(detectFileType(fixture('policies.docx'), 'policies.pdf')).toBe('docx');
    expect(detectFileType(Buffer.from('a,b\n1,2'), 'x.csv')).toBe('csv');
    expect(() => detectFileType(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2]), 'old.doc')).toThrow(
      /\.docx or PDF/,
    );
    expect(() => detectFileType(Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x00]), 'x.bin')).toThrow(
      ExtractError,
    );
    expect(() => detectFileType(Buffer.alloc(0), 'empty.txt')).toThrow(/empty/);
  });

  it('reads a PDF page by page', async () => {
    const sections = await extractFile(fixture('clinic.pdf'), 'clinic.pdf');
    expect(sections).toEqual([
      expect.objectContaining({
        titlePath: 'clinic',
        page: 1,
        text: expect.stringContaining('9 am to 7 pm') as unknown,
      }),
      expect.objectContaining({ page: 2, text: expect.stringContaining('Rs 500') as unknown }),
    ]);
  });

  it('spots text whose font hid the real letters (EC-E09)', () => {
    expect(looksGarbled('Open from 9 am to 7 pm, Monday to Saturday.')).toBe(false);
    expect(looksGarbled('हमारा क्लिनिक सुबह 9 बजे से शाम 7 बजे तक खुला रहता है।')).toBe(false);
    expect(
      looksGarbled(
        '\uE001\uE002\uE003 \uE004\uE005 kk \uE006\uE007\uE008 \uFFFD\uFFFD clinic \uE009\uE00A',
      ),
    ).toBe(true);
    expect(looksGarbled('\uE001\uE002')).toBe(false); // too short to judge
  });

  it('explains a PDF with no text (scanned) and a broken one (EC-E08, EC-E10)', async () => {
    expect((await failure(extractFile(fixture('scanned.pdf'), 'scan.pdf')))?.message).toMatch(
      /no text in it/,
    );
    expect((await failure(extractFile(fixture('broken.pdf'), 'broken.pdf')))?.message).toMatch(
      /could not be read/,
    );
  });

  it('reads a Word file with its headings', async () => {
    const sections = await extractFile(fixture('policies.docx'), 'policies.docx');
    expect(sections).toEqual([
      {
        titlePath: 'policies › Returns policy',
        text: 'You can return any item within 7 days of delivery.',
      },
      {
        titlePath: 'policies › Returns policy › Refund timeline',
        text: 'Refunds reach your account in 5 to 7 working days.',
      },
    ]);
  });

  it("reads Excel's CSV habits: a BOM, ';' separators and quotes (EC-E12)", async () => {
    const sections = await extractFile(fixture('faq.csv'), 'faq.csv');
    expect(sections).toEqual([
      {
        titlePath: 'faq',
        text: 'Q: Do you deliver to Pune?\nA: Yes, in 3 to 5 working days.',
        isFaq: true,
      },
      {
        titlePath: 'faq',
        text: 'Q: Is cash on delivery available?\nA: Yes, on orders under Rs 5,000.',
        isFaq: true,
      },
    ]);
    const table = csvToSections('Name,Price\nBlue kurta,"₹1,299.00"\nRed kurta,₹999', 'Catalog');
    expect(table[0]?.text).toBe('Name: Blue kurta; Price: ₹1,299.00\nName: Red kurta; Price: ₹999');
  });
});

describe('chunking', () => {
  it('keeps short sections whole and Q&A pairs unsplit', () => {
    const chunks = chunkSections([
      {
        titlePath: 'FAQ',
        text: `Q: ${'long question '.repeat(20)}\nA: ${'answer '.repeat(500)}`,
        isFaq: true,
      },
      { titlePath: 'Hours', text: 'Open 9 to 7.' },
    ]);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ isFaq: true, titlePath: 'FAQ' });
    expect(chunks[1]).toMatchObject({ content: 'Open 9 to 7.', isFaq: false });
  });

  it('cuts long text at sentences (Hindi "।" too), with a little overlap', () => {
    const sentence = (i: number) => `यह वाक्य संख्या ${i} है और इसमें कुछ शब्द हैं।`;
    const text = Array.from({ length: 120 }, (_, i) => sentence(i)).join(' ');
    const chunks = chunkSections([{ titlePath: 'Hindi', text }], {
      maxChars: 800,
      overlapChars: 100,
    });
    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) expect(chunk.content.length).toBeLessThanOrEqual(800);
    // Every chunk but the first starts with the end of the one before (the overlap).
    for (let i = 1; i < chunks.length; i += 1) {
      expect(chunks[i - 1]!.content).toContain(chunks[i]!.content.slice(0, 30));
    }
    expect(chunks.slice(1).every((c) => c.content.includes('।'))).toBe(true);
    const all = chunks.map((c) => c.content).join(' ');
    expect(all).toContain(sentence(0));
    expect(all).toContain(sentence(119));
  });
});

describe('robots.txt', () => {
  it('follows the rules for everyone and for ReplyoBot, and lists sitemaps', () => {
    const rules = parseRobots(
      'User-agent: Googlebot\nDisallow: /google-only\n\nUser-agent: *\nUser-agent: ReplyoBot\nDisallow: /admin # private\nDisallow:\n\nSitemap: https://shop.example/sitemap.xml',
    );
    expect(rules).toEqual({ disallow: ['/admin'], sitemaps: ['https://shop.example/sitemap.xml'] });
  });
});
