/**
 * Numbers that must never reach an LLM (ARCHITECTURE §6 step 3, EC-D): payment cards,
 * Aadhaar numbers, PAN, and one-time codes. Checksums keep false alarms down, so order
 * numbers and phone numbers usually survive.
 */

export const REDACTED = '[redacted]';

/** Luhn: every payment card number passes it; a random number does only 1 time in 10. */
function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

// Verhoeff, the checksum inside every Aadhaar number.
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(digits: string): boolean {
  let c = 0;
  const reversed = [...digits].reverse();
  for (let i = 0; i < reversed.length; i += 1) c = D[c]![P[i % 8]![Number(reversed[i])]!]!;
  return c === 0;
}

// Card numbers: 13–19 digits, optionally grouped with spaces or dashes; issuers start 2–6.
const CARD = /\b[2-6](?:[ -]?\d){12,18}\b/g;
// Aadhaar: 12 digits, never starting with 0 or 1, often grouped 4-4-4.
const AADHAAR = /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g;
// PAN: 5 letters, 4 digits, 1 letter.
const PAN = /\b[A-Za-z]{5}\d{4}[A-Za-z]\b/g;
// A 4–8 digit code right after a word like OTP, password or PIN. Not "pin code" or "pincode":
// in India that's the postal code, which delivery questions need.
const OTP =
  /\b(otp|o\.t\.p|passcode|password|verification code|security code|login code|pin(?!\s*code))\b([^\d\n]{0,20})\d{4,8}\b/gi;

export function redactSensitive(text: string): string {
  return text
    .replace(CARD, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 13 && luhnValid(digits) ? REDACTED : match;
    })
    .replace(AADHAAR, (match) => (verhoeffValid(match.replace(/\D/g, '')) ? REDACTED : match))
    .replace(PAN, REDACTED)
    .replace(OTP, (_match, word: string, gap: string) => `${word}${gap}${REDACTED}`);
}
