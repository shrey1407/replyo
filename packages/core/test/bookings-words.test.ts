/**
 * How bookings are named and said (docs/BOOKINGS.md §5, §6): references people can read out and
 * type back, and times as people say them ("Sat 28 Nov, 6–7 pm"), in English and Hindi.
 */
import { describe, expect, it } from 'vitest';
import {
  clockLine,
  dayLabel,
  instantOf,
  momentText,
  newReference,
  normalizeReference,
  REFERENCE_PATTERN,
  timeRange,
  whenText,
} from '../src/index.js';

const TZ = 'Asia/Kolkata';
const at = (date: string, hh: number, mm = 0) => instantOf(date, hh * 60 + mm, TZ);

describe('booking references', () => {
  it('are BK- and four characters without 0, O, 1 or I', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2_000; i += 1) {
      const reference = newReference();
      expect(reference).toMatch(REFERENCE_PATTERN);
      expect(reference.slice(3)).not.toMatch(/[01OI]/);
      seen.add(reference);
    }
    // Random enough that two thousand draws hardly ever repeat.
    expect(seen.size).toBeGreaterThan(1_990);
  });

  it('are read back however people (or the AI) write them', () => {
    for (const typed of ['BK-7KQ2', 'bk-7kq2', 'BK 7KQ2', 'bk7kq2', ' 7kq2 ', 'BK_7KQ2']) {
      expect(normalizeReference(typed), typed).toBe('BK-7KQ2');
    }
    // A code that itself starts with "BK".
    expect(normalizeReference('BKAB')).toBe('BK-BKAB');
  });

  it('refuse what can never be one: the look-alikes, the wrong length', () => {
    for (const typed of [
      'BK-70Q2',
      'BK-7OQ2',
      'BK-1KQ2',
      'BK-IKQ2',
      'BK-7KQ',
      'BK-7KQ22',
      '',
      'BK',
    ]) {
      expect(normalizeReference(typed), typed).toBeUndefined();
    }
  });
});

describe('times as people say them', () => {
  it('names the day (en, hi)', () => {
    expect(dayLabel('en', '2026-11-28')).toBe('Sat 28 Nov');
    expect(dayLabel('hi', '2026-11-28')).toBe('शनि 28 नवंबर');
    expect(dayLabel('en', '2026-12-01')).toBe('Tue 1 Dec');
  });

  it('says a range once when both ends share am or pm, both when they don’t', () => {
    expect(timeRange('en', 18 * 60, 19 * 60)).toBe('6–7 pm');
    expect(timeRange('en', 18 * 60 + 30, 19 * 60 + 30)).toBe('6:30–7:30 pm');
    expect(timeRange('en', 11 * 60, 12 * 60 + 30)).toBe('11 am–12:30 pm');
    expect(timeRange('en', 23 * 60 + 30, 24 * 60 + 30)).toBe('11:30 pm–12:30 am');
    expect(timeRange('en', 0, 60)).toBe('12–1 am');
  });

  it('says the part of the day in Hindi', () => {
    expect(timeRange('hi', 18 * 60, 19 * 60)).toBe('शाम 6–7 बजे');
    expect(timeRange('hi', 9 * 60, 10 * 60)).toBe('सुबह 9–10 बजे');
    expect(timeRange('hi', 11 * 60, 12 * 60 + 30)).toBe('सुबह 11 – दोपहर 12:30 बजे');
    expect(timeRange('hi', 22 * 60, 23 * 60)).toBe('रात 10–11 बजे');
  });

  it('reads a booking on the business’s clock', () => {
    const start = at('2026-11-28', 18);
    const end = at('2026-11-28', 19);
    expect(whenText('en', start, end, TZ)).toBe('Sat 28 Nov, 6–7 pm');
    expect(whenText('hi', start, end, TZ)).toBe('शनि 28 नवंबर, शाम 6–7 बजे');
    // The same instants in London: 12:30–1:30 pm.
    expect(whenText('en', start, end, 'Europe/London')).toBe('Sat 28 Nov, 12:30–1:30 pm');
    expect(momentText('en', at('2026-11-28', 16), TZ)).toBe('Sat 28 Nov, 4 pm');
  });

  it('tells the AI the date and time, with the time zone', () => {
    expect(clockLine(at('2026-11-28', 20, 30), TZ)).toBe(
      'Saturday 28 November 2026 (2026-11-28), 8:30 pm, Asia/Kolkata',
    );
  });
});
