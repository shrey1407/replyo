import { schema, withTenant, type Db } from '@replyo/db';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import { SourceError, type Source } from '../knowledge/sources.js';

const { faqs, kbSources } = schema;

/**
 * A bot's Q&A pairs, one by one (the builder's content tab). Adding goes through addFaqs
 * (knowledge/sources.ts); removing one marks the Q&A source to be read again, like any change
 * to it (D-056). Removing the last pair removes the source.
 */

export type Faq = typeof faqs.$inferSelect;

export function listFaqs(db: Db, tenantId: string, botId: string): Promise<Faq[]> {
  return withTenant(db, tenantId, (tx) =>
    tx.select().from(faqs).where(eq(faqs.botId, botId)).orderBy(desc(faqs.createdAt)),
  );
}

/** Returns the Q&A source to queue for reading, or null when it went with its last pair. */
export async function removeFaq(
  db: Db,
  tenantId: string,
  botId: string,
  faqId: string,
): Promise<Source | null> {
  return withTenant(db, tenantId, async (tx) => {
    const [pair] = await tx
      .delete(faqs)
      .where(and(eq(faqs.id, faqId), eq(faqs.botId, botId)))
      .returning({ sourceId: faqs.sourceId });
    if (!pair) throw new SourceError('not_found', 'No such Q&A pair.');
    const [left] = await tx
      .select({ n: count() })
      .from(faqs)
      .where(eq(faqs.sourceId, pair.sourceId));
    if ((left?.n ?? 0) === 0) {
      await tx.delete(kbSources).where(eq(kbSources.id, pair.sourceId));
      return null;
    }
    const [source] = await tx
      .update(kbSources)
      .set({ status: 'pending', error: null, revision: sql`${kbSources.revision} + 1` })
      .where(eq(kbSources.id, pair.sourceId))
      .returning();
    return source!;
  });
}
