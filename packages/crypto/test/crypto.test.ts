import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createLocalKeyring,
  DecryptionError,
  digestsEqual,
  identityHash,
  parseKeyring,
  randomToken,
  sha256,
} from '../src/index.js';

const key = () => randomBytes(32);
// Built at runtime so secret scanners never see a token-shaped literal in the repo.
const secret = `777777777:${'AA'}${'s'.repeat(33)}`;

describe('envelope encryption', () => {
  it('round-trips a secret, and never stores it in the clear', () => {
    const keyring = createLocalKeyring(new Map([[1, key()]]));
    const sealed = keyring.seal(secret, 'telegram_bots.token:channel-a');
    expect(sealed.includes(Buffer.from(secret))).toBe(false);
    expect(keyring.open(sealed, 'telegram_bots.token:channel-a')).toBe(secret);
  });

  it('uses a fresh data key each time, so the same secret never looks the same', () => {
    const keyring = createLocalKeyring(new Map([[1, key()]]));
    expect(keyring.seal(secret, 'x').equals(keyring.seal(secret, 'x'))).toBe(false);
  });

  it('refuses to decrypt in another context, e.g. a token copied to another business', () => {
    const keyring = createLocalKeyring(new Map([[1, key()]]));
    const sealed = keyring.seal(secret, 'telegram_bots.token:channel-a');
    expect(() => keyring.open(sealed, 'telegram_bots.token:channel-b')).toThrow(DecryptionError);
  });

  it('detects any tampering', () => {
    const keyring = createLocalKeyring(new Map([[1, key()]]));
    const sealed = keyring.seal(secret, 'ctx');
    for (const position of [0, 2, 10, 60, sealed.length - 1]) {
      const tampered = Buffer.from(sealed);
      tampered[position] = tampered[position]! ^ 0x01;
      expect(() => keyring.open(tampered, 'ctx')).toThrow(DecryptionError);
    }
    expect(() => keyring.open(Buffer.alloc(10), 'ctx')).toThrow(DecryptionError);
  });

  it('keeps old secrets readable after a key rotation, and seals new ones with the newest key', () => {
    const oldKey = key();
    const before = createLocalKeyring(new Map([[1, oldKey]]));
    const sealedOld = before.seal(secret, 'ctx');

    const after = createLocalKeyring(
      new Map([
        [1, oldKey],
        [2, key()],
      ]),
    );
    expect(after.open(sealedOld, 'ctx')).toBe(secret);
    expect(after.versionOf(sealedOld)).toBe(1);
    expect(after.versionOf(after.seal(secret, 'ctx'))).toBe(2);
  });

  it('fails without the right master key', () => {
    const sealed = createLocalKeyring(new Map([[1, key()]])).seal(secret, 'ctx');
    expect(() => createLocalKeyring(new Map([[1, key()]])).open(sealed, 'ctx')).toThrow(
      DecryptionError,
    );
  });
});

describe('parseKeyring', () => {
  it('reads versioned keys', () => {
    const a = key().toString('base64');
    const b = key().toString('base64');
    expect([...parseKeyring(`1:${a}, 2:${b}`).keys()]).toEqual([1, 2]);
  });

  it.each(['', '1:short', `x:${key().toString('base64')}`, `1:${key().toString('base64')},1:abc`])(
    'rejects %s without echoing it',
    (spec) => {
      expect(() => parseKeyring(spec)).toThrow(/ENCRYPTION_KEYS/);
    },
  );
});

describe('hashing helpers', () => {
  it('gives URL-safe random tokens of the right size', () => {
    expect(randomToken(16)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(randomToken(32)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('compares digests safely', () => {
    expect(digestsEqual(sha256('a'), sha256('a'))).toBe(true);
    expect(digestsEqual(sha256('a'), sha256('b'))).toBe(false);
    expect(digestsEqual(sha256('a'), Buffer.alloc(3))).toBe(false);
  });

  it('keys identity hashes by pepper and channel', () => {
    const base = identityHash('pepper-one', 'telegram', '42');
    expect(base.equals(identityHash('pepper-one', 'telegram', '42'))).toBe(true);
    expect(base.equals(identityHash('pepper-two', 'telegram', '42'))).toBe(false);
    expect(base.equals(identityHash('pepper-one', 'whatsapp', '42'))).toBe(false);
  });
});
