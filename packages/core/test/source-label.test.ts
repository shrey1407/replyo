/**
 * "From: …" under an answer (D-121): labels a customer recognises, not the names Replyo files
 * content under.
 */
import { describe, expect, it } from 'vitest';
import { sourceLabel } from '../src/index.js';

const hit = (over: Partial<Parameters<typeof sourceLabel>[0]>) => ({
  sourceKind: 'text' as const,
  sourceTitle: 'Returns policy',
  titlePath: 'Returns policy',
  content: 'Refunds take 5 to 7 working days.',
  isFaq: false,
  ...over,
});

describe('source labels (D-121)', () => {
  it('a Q&A pair shows its question, not "Q&A pairs"', () => {
    expect(
      sourceLabel(
        hit({
          sourceKind: 'faq',
          sourceTitle: 'Q&A pairs',
          titlePath: 'Q&A pairs',
          content: 'Q: Do you ship abroad?\nA: Not yet, only within India.',
          isFaq: true,
        }),
      ),
    ).toBe('Do you ship abroad?');
  });

  it("a web page shows its own title, without the site's name, not the site's address", () => {
    expect(
      sourceLabel(
        hit({
          sourceKind: 'website',
          sourceTitle: 'kurtacorner.example/help',
          titlePath: 'Gift wrapping | Kurta Corner › Prices',
        }),
      ),
    ).toBe('Gift wrapping');
  });

  it('a file shows its name without the ending', () => {
    expect(
      sourceLabel(hit({ sourceKind: 'file', sourceTitle: 'clinic-guide.PDF', titlePath: '' })),
    ).toBe('clinic-guide');
  });

  it('a text keeps the title its owner gave it, and long labels are cut', () => {
    expect(sourceLabel(hit({}))).toBe('Returns policy');
    const long = sourceLabel(hit({ sourceTitle: 'x'.repeat(300) }));
    expect(long).toHaveLength(120);
    expect(long.endsWith('…')).toBe(true);
  });

  it('falls back to the source title when a piece has nothing better', () => {
    expect(
      sourceLabel(
        hit({ sourceKind: 'faq', sourceTitle: 'Q&A pairs', content: 'no question', isFaq: true }),
      ),
    ).toBe('Q&A pairs');
    expect(
      sourceLabel(hit({ sourceKind: 'website', sourceTitle: 'shop.example', titlePath: '' })),
    ).toBe('shop.example');
  });
});
