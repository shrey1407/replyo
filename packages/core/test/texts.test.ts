import { telegram } from '@replyo/channels';
import { describe, expect, it } from 'vitest';
import * as texts from '../src/texts.js';

// Values we didn't write, with every character that could break Telegram HTML (EC-N27).
const business = 'Asha & Sons <Clinic> "24x7"';
const url = 'https://replyo.example/privacy?a=1&b=2';

const rendered = (lang: texts.Lang): [string, string][] => [
  ['consentNotice', texts.consentNotice(lang, { business, privacyUrl: url, retentionMonths: 12 })],
  ['consentThanks', texts.consentThanks(lang, business)],
  ['welcomeBack', texts.welcomeBack(lang, business)],
  ['helpText', texts.helpText(lang, business)],
  ['handoffText', texts.handoffText(lang, business)],
  ['privacyText', texts.privacyText(lang, business, url)],
  ['stoppedText', texts.stoppedText(lang, business)],
  ['aiUnavailable', texts.aiUnavailable(lang, business)],
  ['mediaFallback', texts.mediaFallback(lang, business)],
  ['privateChatsOnly', texts.privateChatsOnly('asha_clinic_bot')],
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

describe('the consent notice', () => {
  it.each(['en', 'hi'] as const)(
    '(%s) names the business, the AI, the retention and the privacy link',
    (lang) => {
      const notice = texts.consentNotice(lang, { business, privacyUrl: url, retentionMonths: 12 });
      expect(notice).toContain(telegram.escapeHtml(business));
      expect(notice).toContain('AI');
      expect(notice).toContain('12');
      expect(notice).toContain(telegram.escapeHtml(url));
      expect(notice).toContain('/stop');
    },
  );
});
