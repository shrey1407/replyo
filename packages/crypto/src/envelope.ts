import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Envelope encryption for third-party tokens (D-024, D-044).
 *
 * Each secret gets its own random data key (DEK). The DEK encrypts the secret; a master
 * key encrypts the DEK. Locally the master keys come from ENCRYPTION_KEYS; in production
 * AWS KMS takes the master key's place (Phase 6) and the stored format stays the same.
 *
 * The secret is bound to a context string (e.g. "telegram_bots.token:<channel id>") as
 * GCM additional data: a ciphertext copied into another row — another business's — fails
 * to decrypt.
 *
 * Layout (version 1):
 *   [1] format version · [2] master-key version · [12] DEK iv · [16] DEK tag · [32] wrapped DEK
 *   [12] data iv · [16] data tag · [n] ciphertext
 */

const FORMAT_VERSION = 1;
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + 2;
const WRAPPED_BYTES = IV_BYTES + TAG_BYTES + KEY_BYTES;
const MIN_SEALED_BYTES = HEADER_BYTES + WRAPPED_BYTES + IV_BYTES + TAG_BYTES;

/** Every failure looks the same from outside: no hints about what went wrong. */
export class DecryptionError extends Error {
  constructor() {
    super('cannot decrypt secret');
    this.name = 'DecryptionError';
  }
}

export interface Keyring {
  /** Version of the master key used for new secrets (the highest one). */
  readonly currentVersion: number;
  seal(plaintext: string, context: string): Buffer;
  open(sealed: Buffer, context: string): string;
  /** Master-key version a secret was sealed with: for re-encrypting after a rotation. */
  versionOf(sealed: Buffer): number;
}

/** Parses ENCRYPTION_KEYS: comma-separated `<version>:<base64 of 32 bytes>`. */
export function parseKeyring(spec: string): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  for (const entry of spec
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    const match = /^(\d{1,5}):([A-Za-z0-9+/]+={0,2})$/.exec(entry);
    const key = match ? Buffer.from(match[2]!, 'base64') : undefined;
    const version = match ? Number(match[1]) : 0;
    if (!key || key.length !== KEY_BYTES || version < 1 || version > 65_535 || keys.has(version)) {
      throw new Error('ENCRYPTION_KEYS must be "<version>:<base64 of 32 bytes>", comma-separated');
    }
    keys.set(version, key);
  }
  if (keys.size === 0) throw new Error('ENCRYPTION_KEYS needs at least one key');
  return keys;
}

function gcmEncrypt(key: Buffer, plaintext: Buffer, aad: Buffer) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function gcmDecrypt(key: Buffer, box: Buffer, aad: Buffer): Buffer {
  const iv = box.subarray(0, IV_BYTES);
  const tag = box.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = box.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function createLocalKeyring(keys: ReadonlyMap<number, Buffer>): Keyring {
  if (keys.size === 0) throw new Error('keyring needs at least one key');
  const currentVersion = Math.max(...keys.keys());

  const header = (version: number) => {
    const bytes = Buffer.alloc(HEADER_BYTES);
    bytes.writeUInt8(FORMAT_VERSION, 0);
    bytes.writeUInt16BE(version, 1);
    return bytes;
  };

  return {
    currentVersion,

    seal(plaintext, context) {
      const head = header(currentVersion);
      const dek = randomBytes(KEY_BYTES);
      try {
        const wrapped = gcmEncrypt(keys.get(currentVersion)!, dek, head);
        const data = gcmEncrypt(dek, Buffer.from(plaintext, 'utf8'), Buffer.from(context, 'utf8'));
        return Buffer.concat([head, wrapped, data]);
      } finally {
        dek.fill(0);
      }
    },

    open(sealed, context) {
      if (sealed.length < MIN_SEALED_BYTES || sealed.readUInt8(0) !== FORMAT_VERSION) {
        throw new DecryptionError();
      }
      const masterKey = keys.get(sealed.readUInt16BE(1));
      if (!masterKey) throw new DecryptionError();
      let dek: Buffer | undefined;
      try {
        dek = gcmDecrypt(
          masterKey,
          sealed.subarray(HEADER_BYTES, HEADER_BYTES + WRAPPED_BYTES),
          sealed.subarray(0, HEADER_BYTES),
        );
        return gcmDecrypt(
          dek,
          sealed.subarray(HEADER_BYTES + WRAPPED_BYTES),
          Buffer.from(context, 'utf8'),
        ).toString('utf8');
      } catch {
        throw new DecryptionError();
      } finally {
        dek?.fill(0);
      }
    },

    versionOf(sealed) {
      if (sealed.length < MIN_SEALED_BYTES) throw new DecryptionError();
      return sealed.readUInt16BE(1);
    },
  };
}
