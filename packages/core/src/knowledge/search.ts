import type { TenantTx } from '@replyo/db';
import { sql } from 'drizzle-orm';
import type pg from 'pg';

/**
 * Hybrid search over one bot's content (ARCHITECTURE §7, D-013): meaning (pgvector, cosine
 * distance) and keywords (Postgres full-text), merged with Reciprocal Rank Fusion, so a piece
 * that ranks well in either list rises. Q&A pairs rank a little higher. Only the bot's own
 * pieces (T-41), and only vectors made by the current embedding model (D-014).
 */

export interface SearchHit {
  chunkId: string;
  sourceId: string;
  sourceTitle: string;
  sourceKind: 'text' | 'faq' | 'file' | 'website';
  titlePath: string;
  content: string;
  url: string | null;
  page: number | null;
  isFaq: boolean;
  /** The fused score, Q&A lift included. Only its order means anything. */
  score: number;
  /** Cosine similarity to the question (about 0–1), when meaning search found the piece. */
  similarity: number | null;
}

export interface SearchQuery {
  botId: string;
  /** The question's embedding and the model ID that made it; without it, keywords only. */
  embedding?: { vector: number[]; model: string };
  /** Words to match: the English search query plus the person's own words. */
  keywords: string;
  limit?: number;
}

export const SEARCH = {
  /** How many pieces each list contributes before merging. */
  candidates: 30,
  /** How many go into the prompt. */
  limit: 6,
  /** Reciprocal Rank Fusion: score = Σ 1 / (k + rank). */
  rrfK: 60,
  /**
   * Q&A pairs count as if they ranked half a place higher in each list, and win ties: when a
   * Q&A pair is as good a match as a text piece, the owner's own answer goes first. (A
   * multiplier would be far stronger than it looks: neighbouring RRF scores differ by under
   * 2%, so "× 1.2" lets any Q&A pair near the top beat the best text.)
   */
  faqLift: 0.5,
} as const;

/** Words too common to say what a question is about (English and Hinglish). */
const STOP_WORDS = new Set(
  (
    'the a an and or of to in on for at by is are was be do does did can could will would ' +
    'what when where which who how why your you i me my we our it this that there with from ' +
    'have has any about tell please hi hello kya hai hain ka ki ke ko se me mein kaise kab ' +
    'kahan aur bhi much many long take get got give need want know like also just some more'
  ).split(' '),
);

/**
 * Keywords → an OR query for `to_tsquery`. Only Latin letters and digits go in, so nothing can
 * be read as query syntax; Devanagari is left to meaning search, which handles it far better
 * than Postgres's word splitter does.
 */
export function keywordQuery(text: string): string | null {
  const words = (text.toLowerCase().match(/[\p{Script=Latin}\p{N}]+/gu) ?? []).filter(
    (w) => w.length > 1 && !STOP_WORDS.has(w),
  );
  const unique = [...new Set(words)].slice(0, 30);
  return unique.length > 0 ? unique.join(' | ') : null;
}

interface HitRow extends Record<string, unknown> {
  id: string;
  source_id: string;
  source_title: string;
  source_kind: SearchHit['sourceKind'];
  title_path: string;
  content: string;
  url: string | null;
  page: number | null;
  is_faq: boolean;
  score: string | number;
  similarity: number | null;
}

export async function searchKnowledge(tx: TenantTx, query: SearchQuery): Promise<SearchHit[]> {
  const terms = keywordQuery(query.keywords);
  if (!query.embedding && !terms) return [];
  const vector = query.embedding ? `[${query.embedding.vector.join(',')}]` : null;
  const model = query.embedding?.model ?? null;
  const limit = query.limit ?? SEARCH.limit;
  const k = sql.raw(String(SEARCH.rrfK));
  const candidates = sql.raw(String(SEARCH.candidates));
  const lift = sql.raw(String(SEARCH.faqLift));

  // pgvector ≥ 0.8: keep walking the index until enough rows pass the bot filter.
  await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
  const { rows } = await tx.execute<HitRow>(sql`
    WITH meaning AS (
      SELECT id, is_faq, similarity, row_number() OVER (ORDER BY distance) AS rank
        FROM (SELECT c.id, c.is_faq,
                     c.embedding <=> ${vector}::vector AS distance,
                     1 - (c.embedding <=> ${vector}::vector) AS similarity
                FROM kb_chunks c
               WHERE ${vector}::vector IS NOT NULL
                 AND c.bot_id = ${query.botId}
                 AND c.embedding_model = ${model}
               ORDER BY c.embedding <=> ${vector}::vector
               LIMIT ${candidates}) m
    ),
    keywords AS (
      SELECT id, is_faq, row_number() OVER (ORDER BY weight DESC, id) AS rank
        FROM (SELECT c.id, c.is_faq, ts_rank_cd(c.tsv, q.query) AS weight
                FROM kb_chunks c, (SELECT to_tsquery('simple', ${terms}) AS query) q
               WHERE ${terms}::text IS NOT NULL
                 AND c.bot_id = ${query.botId}
                 AND c.tsv @@ q.query
               ORDER BY weight DESC, c.id
               LIMIT ${candidates}) w
    ),
    fused AS (
      SELECT id, sum(1.0 / (${k} + rank - CASE WHEN is_faq THEN ${lift} ELSE 0 END)) AS score
        FROM (SELECT id, is_faq, rank FROM meaning
              UNION ALL SELECT id, is_faq, rank FROM keywords) ranked
       GROUP BY id
    )
    SELECT c.id, c.source_id, s.title AS source_title, s.kind AS source_kind, c.title_path,
           c.content, c.url, c.page, c.is_faq, m.similarity, f.score
      FROM fused f
      JOIN kb_chunks c ON c.id = f.id
      -- Only the live version of each source (EC-E14).
      JOIN kb_sources s ON s.id = c.source_id AND s.version = c.version
      LEFT JOIN meaning m ON m.id = f.id
     ORDER BY score DESC, c.is_faq DESC, c.id
     LIMIT ${limit}
  `);
  return rows.map((row) => ({
    chunkId: row.id,
    sourceId: row.source_id,
    sourceTitle: row.source_title,
    sourceKind: row.source_kind,
    titlePath: row.title_path,
    content: row.content,
    url: row.url,
    page: row.page,
    isFaq: row.is_faq,
    score: Number(row.score),
    similarity: row.similarity === null ? null : Number(row.similarity),
  }));
}

/** How sure search is: the best piece's closeness in meaning (null when nothing matched by meaning). */
export function searchConfidence(hits: SearchHit[]): number | null {
  const similarities = hits.map((h) => h.similarity).filter((s): s is number => s !== null);
  return similarities.length > 0 ? Math.max(...similarities) : null;
}

/** Ready sources whose pieces were embedded by another model, for re-reading (D-014). */
export async function findStaleEmbeddings(
  pool: pg.Pool,
  model: string,
  limit = 20,
): Promise<{ tenantId: string; sourceId: string }[]> {
  const { rows } = await pool.query<{ tenant_id: string; source_id: string }>(
    'SELECT tenant_id, source_id FROM stale_embedding_sources($1, $2)',
    [model, limit],
  );
  return rows.map((r) => ({ tenantId: r.tenant_id, sourceId: r.source_id }));
}
