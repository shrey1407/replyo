import { telegram } from '@replyo/channels';
import { describe, expect, it } from 'vitest';
import * as texts from '../src/texts.js';

// Values we didn't write, with every character that could break Telegram HTML (EC-N27).
const business = 'Asha & Sons <Clinic> "24x7"';
const url = 'https://replyo.example/privacy?a=1&b=2';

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
