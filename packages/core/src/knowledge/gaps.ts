import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { maskString } from '@replyo/observability';
import { and, desc, eq, sql } from 'drizzle-orm';
import { redactSensitive } from '../ai/redact.js';
import { addFaqs, SourceError, type Source } from './sources.js';

const { knowledgeGaps } = schema;

/**
 * The gap list (ARCHITECTURE §7): questions a bot couldn't answer from its content, so the
 * owner knows what to add next. A question that means the same as an open gap counts toward
 * it instead of adding a row.
 */

export type KnowledgeGap = typeof knowledgeGaps.$inferSelect;

/** Above this closeness in meaning, two questions are the same gap. */
export const GAP_MERGE_SIMILARITY = 0.9;

/** The person's words without anything personal: cards, OTPs, IDs, phone numbers, emails. */
const clean = (text: string) =>
  maskString(redactSensitive(text)).replace(/\s+/g, ' ').trim().slice(0, 500);

export async function recordGap(
  tx: TenantTx,
  input: {
    tenantId: string;
    botId: string;
    question: string;
    /** The understand step's English query; the question itself when there's none. */
    queryEn?: string;
    embedding?: { vector: number[]; model: string };
  },
): Promise<{ gapId: string; merged: boolean }> {
  const question = clean(input.question) || '(no text)';
  const queryEn = clean(input.queryEn ?? '') || question;
  const vector = input.embedding ? `[${input.embedding.vector.join(',')}]` : null;
  const [match] = input.embedding
    ? (
        await tx.execute<{ id: string }>(sql`
          SELECT id FROM knowledge_gaps
           WHERE bot_id = ${input.botId} AND status = 'open'
             AND embedding_model = ${input.embedding.model}
             AND 1 - (embedding <=> ${vector}::vector) > ${GAP_MERGE_SIMILARITY}
           ORDER BY embedding <=> ${vector}::vector
           LIMIT 1`)
      ).rows
    : await tx
        .select({ id: knowledgeGaps.id })
        .from(knowledgeGaps)
        .where(
          and(
            eq(knowledgeGaps.botId, input.botId),
            eq(knowledgeGaps.status, 'open'),
            sql`lower(${knowledgeGaps.queryEn}) = lower(${queryEn})`,
          ),
        )
        .limit(1);
  if (match) {
    await tx
      .update(knowledgeGaps)
      .set({ timesAsked: sql`${knowledgeGaps.timesAsked} + 1`, lastAskedAt: new Date() })
      .where(eq(knowledgeGaps.id, match.id));
    return { gapId: match.id, merged: true };
  }
  const [gap] = await tx
    .insert(knowledgeGaps)
    .values({
      tenantId: input.tenantId,
      botId: input.botId,
      question,
      queryEn,
      embedding: input.embedding?.vector ?? null,
      embeddingModel: input.embedding?.model ?? null,
    })
    .returning({ id: knowledgeGaps.id });
  return { gapId: gap!.id, merged: false };
}

/** Open gaps, most asked first. */
export function listGaps(db: Db, tenantId: string, botId: string, limit = 50) {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(knowledgeGaps)
      .where(and(eq(knowledgeGaps.botId, botId), eq(knowledgeGaps.status, 'open')))
      .orderBy(desc(knowledgeGaps.timesAsked), desc(knowledgeGaps.lastAskedAt))
      .limit(limit),
  );
}

/**
 * "Add answer" (ARCHITECTURE §7): the gap becomes a Q&A pair of its bot, and is closed. The
 * returned source needs reading again, like any change to the Q&A pairs.
 */
export async function answerGap(
  db: Db,
  tenantId: string,
  gapId: string,
  answer: string,
): Promise<Source> {
  const [gap] = await withTenant(db, tenantId, (tx) =>
    tx.select().from(knowledgeGaps).where(eq(knowledgeGaps.id, gapId)),
  );
  if (!gap) throw new SourceError('not_found', 'No such question on the gap list.');
  // The English query reads better as a Q&A question than the person's own words.
  const source = await addFaqs(db, tenantId, gap.botId, [
    { question: gap.queryEn.slice(0, 500), answer },
  ]);
  await closeGap(db, tenantId, gapId, 'answered');
  return source;
}

/** Closes a gap: answered (the owner added the content) or dismissed. */
export async function closeGap(
  db: Db,
  tenantId: string,
  gapId: string,
  status: 'answered' | 'dismissed',
): Promise<boolean> {
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .update(knowledgeGaps)
      .set({ status })
      .where(eq(knowledgeGaps.id, gapId))
      .returning({ id: knowledgeGaps.id }),
  );
  return rows.length > 0;
}
