import { describe, expect, it } from 'vitest';
import { REDACTED, redactSensitive } from '../src/ai/redact.js';
import { verhoeffValid } from '../src/ai/redact.js';

/** A Verhoeff check digit, computed the textbook way (the inverse table), to build test numbers. */
function withVerhoeffDigit(base: string): string {
  const d = [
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
  const p = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
    [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
    [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
    [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
    [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
    [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
    [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
  ];
  const inv = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];
  let c = 0;
  [...base].reverse().forEach((digit, i) => {
    c = d[c]![p[(i + 1) % 8]![Number(digit)]!]!;
  });
  return `${base}${inv[c]}`;
}

describe('redaction before the LLM (ARCHITECTURE §6)', () => {
  it('validates Verhoeff checksums (the textbook example: 236 → 2363)', () => {
    expect(verhoeffValid('2363')).toBe(true);
    expect(verhoeffValid('2364')).toBe(false);
  });

  it('removes card numbers that pass the Luhn check, grouped or not', () => {
    expect(redactSensitive('card 4111 1111 1111 1111 pls')).toBe(`card ${REDACTED} pls`);
    expect(redactSensitive('5555-5555-5555-4444')).toBe(REDACTED);
    expect(redactSensitive('4111111111111112')).toBe('4111111111111112'); // fails Luhn
  });

  it('removes Aadhaar numbers (Verhoeff-valid, 12 digits, never starting 0 or 1)', () => {
    const aadhaar = withVerhoeffDigit('23456789012');
    expect(redactSensitive(`my aadhaar ${aadhaar}`)).toBe(`my aadhaar ${REDACTED}`);
    const spaced = `${aadhaar.slice(0, 4)} ${aadhaar.slice(4, 8)} ${aadhaar.slice(8)}`;
    expect(redactSensitive(spaced)).toBe(REDACTED);
  });

  it('removes PAN and one-time codes, keeping the words around them', () => {
    expect(redactSensitive('PAN is ABCPE1234F')).toBe(`PAN is ${REDACTED}`);
    expect(redactSensitive('OTP is 482913')).toBe(`OTP is ${REDACTED}`);
    expect(redactSensitive('mera otp 7731 hai')).toBe(`mera otp ${REDACTED} hai`);
  });

  it('removes a PIN, but never a postal pin code', () => {
    expect(redactSensitive('my pin is 4321')).toBe(`my pin is ${REDACTED}`);
    expect(redactSensitive('deliver to pin code 560001?')).toBe('deliver to pin code 560001?');
    expect(redactSensitive('pincode 110001')).toBe('pincode 110001');
  });

  it('leaves order numbers, phone numbers, prices and sizes alone', () => {
    const text = 'order 1042, call 9876543210, ₹1499 for size 42';
    expect(redactSensitive(text)).toBe(text);
  });
});
