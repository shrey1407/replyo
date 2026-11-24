import { createHash } from 'node:crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, count, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getBot } from '../bots.js';
import { detectFileType, ExtractError } from './extract.js';

const { blobs, faqs, kbChunks, kbSources } = schema;

/**
 * A bot's content (ARCHITECTURE §7): adding, listing, re-reading and removing sources. Adding
 * only saves; the `ingest` worker reads, cuts and embeds (callers queue it with the returned ID).
 */

export type Source = typeof kbSources.$inferSelect;

export const SOURCE_LIMITS = {
  maxSourcesPerBot: 100,
  maxTextChars: 200_000,
  maxFaqsPerBot: 2_000,
} as const;

/** A problem the owner can fix; the message is safe to show. */
export class SourceError extends Error {
  constructor(
    readonly code: 'invalid_input' | 'not_found' | 'limit' | 'unsupported_file',
    message: string,
  ) {
    super(message);
    this.name = 'SourceError';
  }
}

async function requireBot(tx: TenantTx, botId: string) {
  const bot = await getBot(tx, botId);
  if (!bot) throw new SourceError('not_found', 'No such bot.');
  return bot;
}

async function checkSourceCount(tx: TenantTx, botId: string) {
  const [row] = await tx.select({ n: count() }).from(kbSources).where(eq(kbSources.botId, botId));
  if ((row?.n ?? 0) >= SOURCE_LIMITS.maxSourcesPerBot) {
    throw new SourceError(
      'limit',
      `A bot can have at most ${SOURCE_LIMITS.maxSourcesPerBot} sources. Remove some first.`,
    );
  }
}

const Title = z.string().trim().min(1).max(200);

export async function addTextSource(
  db: Db,
  tenantId: string,
  botId: string,
  input: { title: string; text: string },
): Promise<Source> {
  const title = Title.safeParse(input.title);
  const text = input.text.replace(/^\uFEFF/, '').trim();
  if (!title.success)
    throw new SourceError('invalid_input', 'Give the text a title (up to 200 characters).');
  if (!text) throw new SourceError('invalid_input', 'The text is empty.');
  if (text.length > SOURCE_LIMITS.maxTextChars) {
    throw new SourceError('limit', 'Text sources can be at most 200,000 characters. Split it up.');
  }
  return withTenant(db, tenantId, async (tx) => {
    await requireBot(tx, botId);
    await checkSourceCount(tx, botId);
    const [source] = await tx
      .insert(kbSources)
      .values({ tenantId, botId, kind: 'text', title: title.data, content: text })
      .returning();
    return source!;
  });
}

const FaqItem = z.object({
  question: z.string().trim().min(1).max(500),
  answer: z.string().trim().min(1).max(4000),
});

/** Adds Q&A pairs to the bot's one Q&A source (created on first use) and marks it to re-read. */
export async function addFaqs(
  db: Db,
  tenantId: string,
  botId: string,
  items: { question: string; answer: string }[],
): Promise<Source> {
  const parsed = z.array(FaqItem).min(1).safeParse(items);
  if (!parsed.success) {
    throw new SourceError(
      'invalid_input',
      'Each Q&A pair needs a question (up to 500 characters) and an answer (up to 4,000).',
    );
  }
  return withTenant(db, tenantId, async (tx) => {
    await requireBot(tx, botId);
    let [source] = await tx
      .select()
      .from(kbSources)
      .where(and(eq(kbSources.botId, botId), eq(kbSources.kind, 'faq')))
      .for('update');
    if (!source) {
      await checkSourceCount(tx, botId);
      [source] = await tx
        .insert(kbSources)
        .values({ tenantId, botId, kind: 'faq', title: 'Q&A pairs' })
        .returning();
    }
    const [existing] = await tx.select({ n: count() }).from(faqs).where(eq(faqs.botId, botId));
    if ((existing?.n ?? 0) + parsed.data.length > SOURCE_LIMITS.maxFaqsPerBot) {
      throw new SourceError(
        'limit',
        `A bot can have at most ${SOURCE_LIMITS.maxFaqsPerBot} Q&A pairs.`,
      );
    }
    await tx
      .insert(faqs)
      .values(parsed.data.map((item) => ({ ...item, tenantId, botId, sourceId: source!.id })));
    const [updated] = await tx
      .update(kbSources)
      .set({ status: 'pending', error: null, revision: sql`${kbSources.revision} + 1` })
      .where(eq(kbSources.id, source!.id))
      .returning();
    return updated!;
  });
}

/** Saves a file (stored once per account, however often it's uploaded — EC-E13). */
export async function addFileSource(
  db: Db,
  tenantId: string,
  botId: string,
  input: { fileName: string; bytes: Buffer },
): Promise<Source> {
  const fileName = input.fileName.replace(/[\\/]/g, '_').trim().slice(0, 200) || 'file';
  let mimeType: string;
  try {
    const kind = detectFileType(input.bytes, fileName);
    mimeType = {
      pdf: 'application/pdf',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      csv: 'text/csv',
      markdown: 'text/markdown',
      text: 'text/plain',
    }[kind];
  } catch (err) {
    if (err instanceof ExtractError) throw new SourceError('unsupported_file', err.message);
    throw err;
  }
  const sha256 = createHash('sha256').update(input.bytes).digest();
  return withTenant(db, tenantId, async (tx) => {
    await requireBot(tx, botId);
    await checkSourceCount(tx, botId);
    await tx
      .insert(blobs)
      .values({ tenantId, sha256, sizeBytes: input.bytes.length, mimeType, content: input.bytes })
      .onConflictDoNothing({ target: [blobs.tenantId, blobs.sha256] });
    const [blob] = await tx.select({ id: blobs.id }).from(blobs).where(eq(blobs.sha256, sha256));
    const [source] = await tx
      .insert(kbSources)
      .values({ tenantId, botId, kind: 'file', title: fileName, fileName, blobId: blob!.id })
      .returning();
    return source!;
  });
}

export async function addWebsiteSource(
  db: Db,
  tenantId: string,
  botId: string,
  input: { url: string },
): Promise<Source> {
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new SourceError('invalid_input', 'That is not a valid web address.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new SourceError('invalid_input', 'Use a normal http or https web address.');
  }
  url.hash = '';
  // Where it may reach is checked when it's read, on every request (safe-fetch.ts).
  return withTenant(db, tenantId, async (tx) => {
    await requireBot(tx, botId);
    await checkSourceCount(tx, botId);
    const [source] = await tx
      .insert(kbSources)
      .values({
        tenantId,
        botId,
        kind: 'website',
        title: `${url.host}${url.pathname === '/' ? '' : url.pathname}`.slice(0, 200),
        url: url.toString(),
      })
      .returning();
    return source!;
  });
}

export function listSources(db: Db, tenantId: string, botId: string): Promise<Source[]> {
  return withTenant(db, tenantId, (tx) =>
    tx.select().from(kbSources).where(eq(kbSources.botId, botId)).orderBy(kbSources.createdAt),
  );
}

/**
 * Marks a source to be read again (a changed website, a failed file worth another try). If
 * nothing changed, the read finds that out before embedding, so it costs nothing.
 */
export async function resyncSource(db: Db, tenantId: string, sourceId: string): Promise<Source> {
  return withTenant(db, tenantId, async (tx) => {
    const [source] = await tx
      .update(kbSources)
      .set({ status: 'pending', error: null, revision: sql`${kbSources.revision} + 1` })
      .where(eq(kbSources.id, sourceId))
      .returning();
    if (!source) throw new SourceError('not_found', 'No such source.');
    return source;
  });
}

/** Removes a source and its pieces at once; a stored file goes when nothing else uses it. */
export async function removeSource(db: Db, tenantId: string, sourceId: string): Promise<void> {
  await withTenant(db, tenantId, async (tx) => {
    const [source] = await tx.delete(kbSources).where(eq(kbSources.id, sourceId)).returning();
    if (!source) throw new SourceError('not_found', 'No such source.');
    if (source.blobId) {
      await tx
        .delete(blobs)
        .where(
          and(
            eq(blobs.id, source.blobId),
            sql`NOT EXISTS (SELECT 1 FROM ${kbSources} WHERE ${kbSources.blobId} = ${blobs.id})`,
          ),
        );
    }
  });
}

/** How many searchable pieces a bot has, other sources than `except` (for quotas). */
export async function chunkCount(tx: TenantTx, botId: string, except?: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(kbChunks)
    .where(
      and(
        eq(kbChunks.botId, botId),
        except ? ne(kbChunks.sourceId, except) : undefined,
        // Only the live version of each source counts.
        sql`${kbChunks.version} = (SELECT s.version FROM ${kbSources} s WHERE s.id = ${kbChunks.sourceId})`,
      ),
    );
  return row?.n ?? 0;
}
