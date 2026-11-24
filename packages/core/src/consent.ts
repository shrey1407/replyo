import type { schema } from '@replyo/db';
import { CONSENT_NOTICE_VERSION } from './texts.js';

type Contact = typeof schema.contacts.$inferSelect;

/** Agreed to AI processing, against the current notice (D-037). Required on Telegram. */
export const hasConsent = (contact: Pick<Contact, 'aiConsentAt' | 'consentNoticeVersion'>) =>
  contact.aiConsentAt !== null && (contact.consentNoticeVersion ?? 0) >= CONSENT_NOTICE_VERSION;
