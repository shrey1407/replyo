/**
 * Phone numbers and emails in one shape, so "98765 43210", "+91-98765-43210" and
 * "919876543210" are the same customer. India is the default country (Replyo's first market):
 * a 10-digit number starting 6–9 is an Indian mobile.
 */

/** E.164 ("+919876543210"), or undefined when it can't be a phone number. */
export function normalizePhone(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!/^[+\d][\d\s().-]*$/.test(text)) return undefined;
  let digits = text.replace(/\D/g, '');
  const international = text.startsWith('+') || text.startsWith('00');
  if (text.startsWith('00')) digits = digits.slice(2);
  if (international) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : undefined;
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]/.test(digits[2]!)) {
    return `+${digits}`;
  }
  // Telegram sends a shared contact's number in full international form, without the "+".
  if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith('0')) return `+${digits}`;
  return undefined;
}

/** A number we'd call back: an Indian mobile, or any other country's full number. */
export function isCallablePhone(e164: string): boolean {
  return e164.startsWith('+91') ? /^\+91[6-9]\d{9}$/.test(e164) : /^\+[1-9]\d{7,14}$/.test(e164);
}

const EMAIL =
  /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$/;

/** Lower-case, or undefined when it isn't an email address. */
export function normalizeEmail(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && EMAIL.test(email) ? email : undefined;
}
