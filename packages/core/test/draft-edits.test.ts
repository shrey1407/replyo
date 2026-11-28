/**
 * How much a person changed an AI draft (the inbox's AI drafts): the number kept on the reply
 * instead of the draft itself.
 */
import { describe, expect, it } from 'vitest';
import { changeRatio, EDIT_COMPARE_MAX } from '../src/index.js';

describe('changeRatio', () => {
  it('is 0 for a draft sent as written, spacing aside', () => {
    expect(changeRatio('Your refund takes 5 days.', 'Your refund takes 5 days.')).toBe(0);
    expect(changeRatio('Your refund\ntakes 5 days.', '  Your refund  takes 5 days.\n')).toBe(0);
    expect(changeRatio('', '')).toBe(0);
  });

  it('is 1 when nothing of the draft is kept', () => {
    expect(changeRatio('abc', 'xyz')).toBe(1);
    expect(changeRatio('Hello there', '')).toBe(1);
    expect(changeRatio('', 'Written from scratch')).toBe(1);
  });

  it('measures a small edit as a small share of the longer text', () => {
    // "5" → "7": one character of 25.
    expect(changeRatio('Your refund takes 5 days.', 'Your refund takes 7 days.')).toBe(0.04);
    // A sentence added: 16 new characters of 41.
    const draft = 'Your refund takes 5 days.';
    expect(changeRatio(draft, `${draft} Sorry for that!`)).toBe(
      Math.round((16 / 41) * 1000) / 1000,
    );
    // Case counts: "your" → "Your" is one character changed.
    expect(changeRatio('your order', 'Your order')).toBe(0.1);
  });

  it('counts an emoji or a Hindi letter as one character', () => {
    expect(changeRatio('Thanks 🙏', 'Thanks 👍')).toBe(Math.round((1 / 8) * 1000) / 1000);
    expect(changeRatio('धन्यवाद', 'धन्यवाद')).toBe(0);
  });

  it('stays quick and never under-counts on long rewrites past the cap', () => {
    const draft = 'a'.repeat(4_000);
    const sent = 'b'.repeat(4_000);
    const started = Date.now();
    expect(changeRatio(draft, sent)).toBe(1);
    // A long middle edit: the part past the cap counts as changed, so it's at least the truth.
    const long = 'x'.repeat(EDIT_COMPARE_MAX * 2);
    const edited = `start ${long} end`;
    const kept = `start ${'y'.repeat(EDIT_COMPARE_MAX * 2)} end`;
    expect(changeRatio(edited, kept)).toBeGreaterThan(0.9);
    // Same text with a word changed in the middle of 4,000 characters: exact, and small.
    const text = `${'word '.repeat(400)}middle ${'word '.repeat(400)}`;
    expect(changeRatio(text, text.replace('middle', 'centre'))).toBeLessThan(0.01);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
