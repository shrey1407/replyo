import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { zipSync } from 'fflate';

/**
 * A Word file is a ZIP archive, and a ZIP can be a "bomb": a few kilobytes that unpack to
 * gigabytes and take the whole worker down (T-08). mammoth unpacks each part it reads in memory,
 * so it never gets the upload itself:
 *
 * 1. The archive's table of contents (its central directory, at the end of the file) is read
 *    first, and the file refused if it has too many parts, or its text claims too much space or
 *    an unusual packing ratio — before anything is unpacked.
 * 2. Only the parts mammoth reads for text (XML) are unpacked, one at a time, in Node's thread
 *    pool rather than on the event loop, each stopped at the size it claims: a file that lies
 *    about its sizes gets no further. Pictures are never unpacked.
 * 3. mammoth gets a fresh archive of just those parts.
 *
 * mammoth needs about 50 times the XML's size in memory, so the XML limit is the memory cap:
 * 10 MB of XML is about 500 MB, and holds more text than one source's 2,000 pieces can.
 */

export interface DocxLimits {
  /** Parts in the archive (Apache POI's default). */
  maxEntries: number;
  /** All the XML together, unpacked. */
  maxXmlBytes: number;
  /** Unpacked size ÷ packed size, for parts over 1 MB (Apache POI's default is 100). */
  maxRatio: number;
}

export const DOCX_LIMITS: DocxLimits = {
  maxEntries: 1_000,
  maxXmlBytes: 10 * 1024 * 1024,
  maxRatio: 100,
};

/** Why a Word file was refused before mammoth saw it. */
export class DocxRefusedError extends Error {
  constructor(readonly problem: 'damaged' | 'too_big') {
    super(problem === 'damaged' ? 'not a readable ZIP archive' : 'unpacks to too much');
    this.name = 'DocxRefusedError';
  }
}

interface Entry {
  name: string;
  flags: number;
  method: number;
  packedSize: number;
  size: number;
  localHeader: number;
}

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
/** A size of 0xFFFFFFFF means "see the ZIP64 record": never needed for a 20 MB upload. */
const ZIP64 = 0xffffffff;
const STORED = 0;
const DEFLATED = 8;

const inflate = promisify(inflateRaw);
const damaged = () => new DocxRefusedError('damaged');

/** The table of contents: the end record points to it (APPNOTE 4.3.12 and 4.3.16). */
function readDirectory(zip: Buffer, maxEntries: number): { entries: Entry[]; start: number } {
  // The end record is the last 22 bytes, unless a comment of up to 64 KB follows it.
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i -= 1) {
    if (zip.readUInt32LE(i) === END_OF_DIRECTORY) {
      end = i;
      break;
    }
  }
  if (end < 0) throw damaged();
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  if (count > maxEntries) throw new DocxRefusedError('too_big');
  const entries: Entry[] = [];
  let at = start;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > end || zip.readUInt32LE(at) !== DIRECTORY_ENTRY) throw damaged();
    const nameLength = zip.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (next > end) throw damaged();
    entries.push({
      name: zip.toString('utf8', at + 46, at + 46 + nameLength),
      flags: zip.readUInt16LE(at + 8),
      method: zip.readUInt16LE(at + 10),
      packedSize: zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      localHeader: zip.readUInt32LE(at + 42),
    });
    at = next;
  }
  return { entries, start };
}

/** One part's bytes, never unpacked past the size the table of contents gives it. */
async function unpack(zip: Buffer, entry: Entry, dataEnd: number): Promise<Buffer> {
  const header = entry.localHeader;
  if (header + 30 > dataEnd || zip.readUInt32LE(header) !== LOCAL_HEADER) throw damaged();
  const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
  if (start + entry.packedSize > dataEnd) throw damaged();
  const packed = zip.subarray(start, start + entry.packedSize);
  if (entry.method === STORED) {
    if (entry.packedSize !== entry.size) throw damaged();
    return packed;
  }
  let bytes: Buffer;
  try {
    bytes = await inflate(packed, { maxOutputLength: Math.max(1, entry.size) });
  } catch (err) {
    // More than it claimed: a bomb that lies about its sizes.
    const tooBig = (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE';
    throw tooBig ? new DocxRefusedError('too_big') : damaged();
  }
  if (bytes.length !== entry.size) throw damaged();
  return bytes;
}

/** The parts of a Word file that hold its text, checked and unpacked, as a new archive. */
export async function docxTextParts(zip: Buffer, limits = DOCX_LIMITS): Promise<Buffer> {
  const { entries, start } = readDirectory(zip, limits.maxEntries);
  const parts = entries.filter((entry) => /\.(xml|rels)$/i.test(entry.name));
  let total = 0;
  for (const part of parts) {
    // Encrypted, ZIP64 or packed some other way: no Word program writes its text like that.
    const unusual =
      (part.flags & 1) !== 0 ||
      (part.method !== STORED && part.method !== DEFLATED) ||
      part.size === ZIP64 ||
      part.packedSize === ZIP64;
    if (unusual) throw damaged();
    total += part.size;
    const tooPacked = part.size > 1024 * 1024 && part.size > part.packedSize * limits.maxRatio;
    if (total > limits.maxXmlBytes || tooPacked) throw new DocxRefusedError('too_big');
  }
  const files: Record<string, Uint8Array> = {};
  for (const part of parts) files[part.name] = await unpack(zip, part, start);
  // Stored, not packed again: mammoth only has to copy it out.
  const fresh = zipSync(files, { level: 0 });
  return Buffer.from(fresh.buffer, fresh.byteOffset, fresh.byteLength);
}
