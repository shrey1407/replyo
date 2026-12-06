import { telegram } from '@replyo/channels';
import { describe, expect, it } from 'vitest';
import * as texts from '../src/texts.js';

// Values we didn't write, with every character that could break Telegram HTML (EC-N27).
const business = 'Asha & Sons <Clinic> "24x7"';
const url = 'https://replyo.example/privacy?a=1&b=2';

/** A booking's facts (docs/BOOKINGS.md §6), with owner- and customer-written values to escape. */
const booking = (lang: texts.Lang): texts.BookingFacts => ({
  business,
  reference: 'BK-7KQ2',
  service: '5-a-side <match> & "fun"',
  when: lang === 'hi' ? 'शनि 28 नवंबर, शाम 6–7 बजे' : 'Sat 28 Nov, 6–7 pm',
  resource: 'Turf <A> & B',
  price: '₹1,200',
  name: 'Ravi <Kumar> & co',
  phone: '+919876543210',
});
const freeBooking = (lang: texts.Lang): texts.BookingFacts => {
  const { price: _price, phone: _phone, name: _name, ...rest } = booking(lang);
  return rest;
};

const rendered = (lang: texts.Lang): [string, string][] => [
  [
    'consentNotice',
    texts.consentNotice(lang, { business, privacyUrl: url, retentionMonths: 12, handoff: true }),
  ],
  [
    'consentNotice without handoff',
    texts.consentNotice(lang, { business, privacyUrl: url, retentionMonths: 12, handoff: false }),
  ],
  ['consentThanks', texts.consentThanks(lang, business)],
  ['welcomeBack', texts.welcomeBack(lang, business)],
  ['helpText', texts.helpText(lang, business, true)],
  ['helpText without handoff', texts.helpText(lang, business, false)],
  ['noHandoffText', texts.noHandoffText(lang, business, 'help@shop.example & +91 80 4000 1234')],
  ['noHandoffText without a contact', texts.noHandoffText(lang, business, null)],
  ['handoffText', texts.handoffText(lang, business)],
  ['privacyText', texts.privacyText(lang, business, url)],
  ['stoppedText', texts.stoppedText(lang, business)],
  ['aiUnavailableNoHandoff', texts.aiUnavailableNoHandoff(lang, business, 'a & b')],
  [
    'aiUnavailableNoHandoff, not soon, no contact',
    texts.aiUnavailableNoHandoff(lang, business, null, false),
  ],
  ['mediaFallback', texts.mediaFallback(lang, business)],
  ['privateChatsOnly', texts.privateChatsOnly('asha_clinic_bot')],
  ['emergencyLine', texts.emergencyLine(lang)],
  [
    'emergencyFirst before a handover',
    texts.emergencyFirst(lang, texts.handoffText(lang, business)),
  ],
  ['bookingHeld', texts.bookingHeld(lang, booking(lang), 10)],
  ['bookingHeld, free, nobody named', texts.bookingHeld(lang, freeBooking(lang), 10)],
  [
    'bookingConfirmed',
    texts.bookingConfirmed(lang, booking(lang), { changeUntil: 'Sat 28 Nov, 4 pm <ish>' }),
  ],
  [
    'bookingConfirmed, moved, past the deadline',
    texts.bookingConfirmed(lang, booking(lang), { moved: true }),
  ],
  ['bookingPending', texts.bookingPending(lang, booking(lang))],
  ['bookingPending, moved', texts.bookingPending(lang, booking(lang), { moved: true })],
  ['bookingApproved', texts.bookingApproved(lang, booking(lang))],
  ['bookingDeclined', texts.bookingDeclined(lang, booking(lang))],
  [
    'bookingCancelledByBusiness with a reason',
    texts.bookingCancelledByBusiness(lang, booking(lang), 'Rain <again>\n\n\n& flooding.  '),
  ],
  ['bookingCancelledByBusiness', texts.bookingCancelledByBusiness(lang, booking(lang))],
  ...paymentTexts(lang),
];

/** Bookings' advances (docs/BOOKINGS.md §11, §12), with a link and amounts to escape. */
const link = 'https://rzp.example/i/AbC?x=1&y=<2>';
const ask = (lang: texts.Lang) => ({
  advance: '₹500',
  link,
  until: lang === 'hi' ? 'शनि 28 नवंबर, शाम 5:26 बजे' : 'Sat 28 Nov, 5:26 pm',
});
const paymentTexts = (lang: texts.Lang): [string, string][] => [
  ['bookingHeld with an advance', texts.bookingHeld(lang, booking(lang), 10, { advance: '₹500' })],
  ['bookingPaymentLink', texts.bookingPaymentLink(lang, booking(lang), ask(lang))],
  ['bookingApprovedPay', texts.bookingApprovedPay(lang, booking(lang), ask(lang))],
  [
    'bookingPaid',
    texts.bookingPaid(lang, booking(lang), {
      amount: '₹500',
      changeUntil: 'Sat 28 Nov, 4 pm',
      refundUntil: 'Fri 27 Nov, 6 pm',
    }),
  ],
  ['bookingPaid, past both deadlines', texts.bookingPaid(lang, booking(lang), { amount: '₹500' })],
  ['bookingPaymentExpired', texts.bookingPaymentExpired(lang, booking(lang))],
  [
    'bookingRefundedSlotTaken with free times',
    texts.bookingRefundedSlotTaken(lang, booking(lang), {
      amount: '₹500',
      freeTimes: 'Sun 29 Nov, 6–7 pm · Mon 30 Nov, 7–8 pm',
    }),
  ],
  [
    'bookingRefundedSlotTaken, nothing free',
    texts.bookingRefundedSlotTaken(lang, booking(lang), { amount: '₹500' }),
  ],
  ['bookingRefundedDouble', texts.bookingRefundedDouble(lang, booking(lang), '₹500')],
  ['bookingRefundedCancelled', texts.bookingRefundedCancelled(lang, booking(lang), '₹500')],
  [
    'bookingCancelledByCustomer, refunded',
    texts.bookingCancelledByCustomer(lang, booking(lang), { refund: '₹500' }),
  ],
  [
    'bookingCancelledByCustomer, kept',
    texts.bookingCancelledByCustomer(lang, booking(lang), { kept: '₹500' }),
  ],
  [
    'bookingCancelKeepsAdvance',
    texts.bookingCancelKeepsAdvance(lang, booking(lang), {
      advance: '₹500',
      refundUntil: 'Fri 27 Nov, 6 pm',
    }),
  ],
  [
    'bookingCancelledByBusiness with a refund',
    texts.bookingCancelledByBusiness(lang, booking(lang), 'Rain', { refund: '₹500' }),
  ],
  ['bookingDeclined with a refund', texts.bookingDeclined(lang, booking(lang), { refund: '₹500' })],
];

describe.each(['en', 'hi'] as const)('fixed customer texts (%s)', (lang) => {
  it.each(rendered(lang))('%s breaks lines only where we meant to', (_name, text) => {
    // Telegram shows every newline and space. A code formatter once re-wrapped these
    // templates as if they were web HTML, splitting sentences mid-line.
    expect(text).not.toMatch(/^[ \t]|[ \t]$/m);
    expect(text).not.toMatch(/\n{3,}/);
  });

  it.each(rendered(lang))(
    '%s is valid Telegram HTML with the outside values escaped',
    (_name, text) => {
      const tags = text.match(/<[^>]*>/g) ?? [];
      expect(tags.every((tag) => tag === '<b>' || tag === '</b>')).toBe(true);
      expect(tags.filter((tag) => tag === '<b>')).toHaveLength(tags.length / 2);
      expect(text.replace(/<\/?b>/g, '')).not.toMatch(/[<>]/);
      expect(text).not.toMatch(/&(?!amp;|lt;|gt;|quot;)/);
    },
  );

  it.each(rendered(lang))('%s fits in one Telegram message', (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(telegram.TELEGRAM_LIMITS.maxTextLength);
  });
});

describe('booking texts (docs/BOOKINGS.md §6)', () => {
  it.each(['en', 'hi'] as const)('(%s) the hold summary has everything to say yes to', (lang) => {
    const text = texts.bookingHeld(lang, booking(lang), 10);
    expect(text).toContain('BK-7KQ2');
    expect(text).toContain('₹1,200');
    expect(text).toContain(booking(lang).when);
    expect(text).toContain(telegram.escapeHtml('Turf <A> & B'));
    expect(text).toContain('YES');
    expect(text).toContain('10');
    expect(text.split('\n')[0]).toBe(`<b>${telegram.escapeHtml(booking(lang).service)}</b>`);
  });

  it.each(['en', 'hi'] as const)('(%s) a free service has no price line', (lang) => {
    const text = texts.bookingHeld(lang, freeBooking(lang), 10);
    expect(text).not.toContain('₹');
    expect(text.split('\n')).toHaveLength(4);
  });

  it('says the deadline only when there still is one, and "moved" for a move', () => {
    expect(
      texts.bookingConfirmed('en', booking('en'), { changeUntil: 'Sat 28 Nov, 4 pm' }),
    ).toContain('You can cancel or move it here until Sat 28 Nov, 4 pm.');
    expect(texts.bookingConfirmed('en', booking('en'))).not.toContain('until');
    expect(texts.bookingConfirmed('en', booking('en'), { moved: true })).toMatch(/^<b>Moved!<\/b>/);
  });

  it.each(['en', 'hi'] as const)(
    '(%s) the summary for an advance says the price, the advance, and that YES brings the link',
    (lang) => {
      const text = texts.bookingHeld(lang, booking(lang), 10, { advance: '₹500' });
      expect(text).toContain('₹1,200');
      expect(text).toContain('₹500');
      expect(text).toContain('YES');
      expect(text).toContain('10');
      // The reference stays on its own line: the mock AI (and people) find it there.
      expect(text).toContain(lang === 'hi' ? 'संदर्भ: BK-7KQ2' : 'Ref: BK-7KQ2');
      if (lang === 'en') expect(text).toContain('Reply YES to get the payment link');
    },
  );

  it.each(['en', 'hi'] as const)(
    '(%s) the payment link message carries the link, the advance and until when it is held',
    (lang) => {
      const text = texts.bookingPaymentLink(lang, booking(lang), ask(lang));
      expect(text).toContain(telegram.escapeHtml(link));
      expect(text).toContain('₹500');
      expect(text).toContain(ask(lang).until);
      expect(text).toContain('BK-7KQ2');
    },
  );

  it('says "Paid ₹500. Booked!", and the refund deadline only while it is ahead', () => {
    const paid = texts.bookingPaid('en', booking('en'), {
      amount: '₹500',
      refundUntil: 'Fri 27 Nov, 6 pm',
    });
    expect(paid).toMatch(/^<b>Paid ₹500\. Booked!<\/b>/);
    expect(paid).toContain('Cancel by Fri 27 Nov, 6 pm to get the advance back.');
    expect(texts.bookingPaid('en', booking('en'), { amount: '₹500' })).not.toContain('Cancel by');
  });

  it('warns before a cancellation keeps the advance, and asks for a YES to go ahead', () => {
    const warning = texts.bookingCancelKeepsAdvance('en', booking('en'), {
      advance: '₹500',
      refundUntil: 'Fri 27 Nov, 6 pm',
    });
    expect(warning).toContain('the advance of ₹500 is not refunded');
    expect(warning).toContain('Reply YES to cancel anyway');
    expect(warning).toContain('BK-7KQ2');
  });

  it("keeps the team's reason on one line, without doubled full stops", () => {
    expect(texts.bookingCancelledByBusiness('en', booking('en'), 'Rain\nagain.')).toContain(
      'Reason: Rain again.',
    );
    expect(texts.bookingCancelledByBusiness('en', booking('en'), '   ')).not.toContain('Reason');
  });
});

describe('emergencies (D-120)', () => {
  it.each(['en', 'hi'] as const)('the line names both numbers (%s)', (lang) => {
    expect(texts.emergencyLine(lang)).toContain('112');
    expect(texts.emergencyLine(lang)).toContain('108');
  });

  it('comes first, alone when there is nothing else to say', () => {
    expect(texts.emergencyFirst('en', '  Stay with him.\n')).toBe(
      `${texts.emergencyLine('en')}\n\nStay with him.`,
    );
    expect(texts.emergencyFirst('en', '')).toBe(texts.emergencyLine('en'));
  });
});

describe('the consent notice', () => {
  it.each(['en', 'hi'] as const)(
    '(%s) names the business, the AI, the retention and the privacy link',
    (lang) => {
      const notice = texts.consentNotice(lang, {
        business,
        privacyUrl: url,
        retentionMonths: 12,
        handoff: true,
      });
      expect(notice).toContain(telegram.escapeHtml(business));
      expect(notice).toContain('AI');
      expect(notice).toContain('12');
      expect(notice).toContain(telegram.escapeHtml(url));
      expect(notice).toContain('/stop');
    },
  );
});

describe('bots without handoff (D-050)', () => {
  it.each(['en', 'hi'] as const)('(%s) never promise a person, or list /human', (lang) => {
    const facts = { business, privacyUrl: url, retentionMonths: 12, handoff: false };
    const person = lang === 'hi' ? 'व्यक्ति' : 'person';
    expect(texts.consentNotice(lang, facts)).not.toContain(person);
    expect(texts.whatsappNotice(lang, facts)).not.toContain(person);
    expect(texts.helpText(lang, business, false)).not.toContain('/human');
    expect(texts.botCommands(lang, false).map((c) => c.command)).not.toContain('human');
    expect(texts.botCommands(lang, true).map((c) => c.command)).toContain('human');
  });

  it.each(['en', 'hi'] as const)(
    '(%s) when the AI can\'t answer: no person, and no "ask again soon" that wouldn\'t help',
    (lang) => {
      const person = lang === 'hi' ? 'व्यक्ति' : 'person';
      const again = lang === 'hi' ? 'फिर पूछें' : 'ask again';
      expect(texts.aiUnavailableNoHandoff(lang, business, null)).not.toContain(person);
      expect(texts.aiUnavailableNoHandoff(lang, business, null)).toContain(again);
      expect(texts.aiUnavailableNoHandoff(lang, business, null, false)).not.toContain(again);
    },
  );

  it('shares the contact, escaped', () => {
    expect(texts.noHandoffText('en', business, 'a & b')).toContain('a &amp; b');
  });
});
