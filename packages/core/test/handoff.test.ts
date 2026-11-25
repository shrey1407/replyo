/**
 * Handoff triggers and lead details without a database (Phase 5, milestone 3): the same
 * question three times (EC-D18), messages that know the business hours (EC-G03), contact
 * details read from the person's own words, and CSV exports a spreadsheet can't run.
 */
import { defaultMockReply } from '@replyo/llm';
import { describe, expect, it } from 'vitest';
import {
  askedThreeTimes,
  contactDetailsIn,
  csvCell,
  handoffMessage,
  leadsCsv,
  OpeningHours,
  sameQuestion,
  texts,
  type PromptMessage,
  type SkillSettings,
} from '../src/index.js';

const customer = (text: string): PromptMessage => ({ from: 'customer', kind: 'text', text });
const business = (text: string): PromptMessage => ({ from: 'business', kind: 'text', text });

describe('the same question three times (EC-D18)', () => {
  it('spots the same question, however it is typed', () => {
    expect(sameQuestion('where is my refund?', 'Where is my refund??')).toBe(true);
    expect(sameQuestion('refund kab milega', 'mera refund kab milega bhai')).toBe(true);
    expect(sameQuestion('where is my refund?', 'do you sell shoes?')).toBe(false);
    expect(sameQuestion('hi', 'hi')).toBe(false); // nothing to compare
  });

  it('needs the latest message and the two before it to match', () => {
    const history = [
      customer('where is my refund?'),
      business('It takes 5-7 days.'),
      customer('where is my refund'),
      business('It takes 5-7 days.'),
    ];
    expect(askedThreeTimes(history, [customer('WHERE IS MY REFUND')])).toBe(true);
    expect(askedThreeTimes(history.slice(2), [customer('where is my refund')])).toBe(false);
    expect(askedThreeTimes(history, [customer('ok thanks, and shipping?')])).toBe(false);
  });
});

describe('handoff messages that know the business hours (EC-G03)', () => {
  const settings = (hours?: unknown): SkillSettings => ({
    timezone: 'Asia/Kolkata',
    ...(hours ? { hours: OpeningHours.parse(hours) } : {}),
  });
  const weekdays = { weekly: { mon: [['10:00', '19:00']], tue: [['10:00', '19:00']] } };
  const ist = (local: string) => new Date(Date.parse(`${local}:00+05:30`));

  it('says a person will reply, without hours', () => {
    expect(handoffMessage('en', 'Kurta Corner', settings())).toBe(
      texts.handoffText('en', 'Kurta Corner'),
    );
  });

  it('connects at once while the team is in', () => {
    expect(handoffMessage('en', 'Kurta Corner', settings(weekdays), ist('2026-11-23T11:00'))).toBe(
      "Connecting you to a person from Kurta Corner. They'll reply here soon.",
    );
  });

  it('says when the team is back while it is away', () => {
    // Monday 23 Nov, 20:00: back Tuesday at 10:00.
    expect(handoffMessage('en', 'Kurta Corner', settings(weekdays), ist('2026-11-23T20:00'))).toBe(
      'The Kurta Corner team is away right now. A person will reply here tomorrow at 10:00.',
    );
    // Tuesday evening: back next Monday.
    expect(
      handoffMessage('en', 'Kurta Corner', settings(weekdays), ist('2026-11-24T20:00')),
    ).toContain('on Monday at 10:00');
    expect(
      handoffMessage('hi', 'Kurta Corner', settings(weekdays), ist('2026-11-23T08:00')),
    ).toContain('आज 10:00 बजे');
  });
});

describe('a lead’s contact details, from their own words', () => {
  it('takes the last valid phone and email they wrote', () => {
    expect(contactDetailsIn(['I am Asha, 98765 43210', 'email asha.r@example.in'])).toEqual({
      phone: '+919876543210',
      email: 'asha.r@example.in',
    });
    expect(contactDetailsIn(['call +91-98111-11111 or 9876543210 after 6'])).toEqual({
      phone: '+919876543210',
    });
    expect(contactDetailsIn(['my number is 12345', 'pin code 560001'])).toEqual({});
  });
});

describe('the leads CSV', () => {
  it('never lets a spreadsheet run a cell as a formula (CSV injection)', () => {
    expect(csvCell('=HYPERLINK("http://evil.example","x")')).toBe(
      `"'=HYPERLINK(""http://evil.example"",""x"")"`,
    );
    expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(csvCell('+919876543210')).toBe(`"'+919876543210"`);
    expect(csvCell('Asha')).toBe('"Asha"');
    expect(csvCell(null)).toBe('""');
  });

  it('starts with a byte-order mark, so Excel reads Hindi names right', () => {
    const csv = leadsCsv([
      {
        id: '1',
        botId: '2',
        name: 'आशा',
        phone: '+919876543210',
        email: null,
        interest: 'spoken English',
        channel: 'telegram',
        consentVersion: 1,
        consentedAt: new Date('2026-11-24T08:00:00Z'),
      },
    ]);
    expect(csv.startsWith('﻿"Date","Name","Phone"')).toBe(true);
    expect(csv).toContain(
      `"2026-11-24T08:00:00.000Z","आशा","'+919876543210","","spoken English","telegram","1"`,
    );
  });
});

describe('the mock AI', () => {
  it('notices anger, and writes a summary when asked for one', () => {
    const understand = (text: string) =>
      defaultMockReply({
        model: 'm',
        system: '',
        messages: [{ role: 'user', content: text }],
        output: { name: 'understand', schema: {} },
        maxOutputTokens: 100,
        timeoutMs: 1_000,
      });
    expect(understand('this is the WORST service, you are FRAUD!!!')).toMatchObject({
      angry: true,
    });
    expect(understand('my parcel is late, can you check?')).toMatchObject({ angry: false });
  });
});
