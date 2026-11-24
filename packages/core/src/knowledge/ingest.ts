import { createHash } from 'node:crypto';
import { schema, withTenant, type Db } from '@replyo/db';
import { costMicroUsd, isLlmError, type LlmProvider } from '@replyo/llm';
import { and, asc, eq, ne } from 'drizzle-orm';
import { chunkSections, embeddingInput } from './chunk.js';
import { crawlSite, DEFAULT_CRAWL_LIMITS, type CrawlLimits } from './crawl.js';
import {
  ExtractError,
  extractFile,
  faqSection,
  GARBLED_PDF_MESSAGE,
  textToSections,
  type Section,
} from './extract.js';
import { FetchRefusedError, type SafeFetcher } from './safe-fetch.js';
import { chunkCount } from './sources.js';

const { blobs, faqs, kbChunks, kbSources, llmRuns } = schema;

/**
 * Reading one source into searchable pieces (ARCHITECTURE §7): extract → cut → skip if
 * unchanged → embed → swap the new version in, in one transaction, so people never see a
 * half-read source (EC-E14).
 *
 * - Problems with the content end as `failed`, with a message the owner can act on.
 * - Provider outages throw, so the queue retries (EC-E15); the source goes back to `pending`.
 * - A change during the read (more Q&A pairs, a re-sync) raises the source's revision and
 *   queues a job of its own. This read then ends as `superseded` and leaves the source alone:
 *   an older read never overwrites a newer one.
 */

export interface IngestLimits {
  maxChunksPerSource: number;
  maxChunksPerBot: number;
  /** Pieces per embedding request. */
  embedBatch: number;
}

export const INGEST_LIMITS = {
  maxChunksPerSource: 2_000,
  maxChunksPerBot: 10_000,
  embedBatch: 100,
} as const satisfies IngestLimits;

export interface IngestDependencies {
  db: Db;
  llm: LlmProvider;
  embedding: { model: string; dimensions: number; timeoutMs: number };
  fetcher: SafeFetcher;
  crawlLimits?: CrawlLimits;
  /** Defaults to INGEST_LIMITS; tests make them small. */
  ingestLimits?: IngestLimits;
  logger: { warn(obj: object, msg?: string): void; error(obj: object, msg?: string): void };
}

export interface IngestResult {
  status: 'ready' | 'unchanged' | 'failed' | 'skipped' | 'superseded';
  chunks?: number;
  error?: string;
}

/** Another worker is reading this source if it started less than this long ago. */
const PROCESSING_TIMEOUT_MS = 15 * 60_000;
/** Part of the content hash: bump it when cutting changes, so re-syncs rebuild the pieces. */
const PIPELINE_VERSION = 1;

/**
 * The embedding model's ID is part of it too: after a model change (or a switch from the mock
 * to a real key) every source is embedded again on its next read (D-014).
 */
const hashOf = (sections: Section[], model: string) =>
  createHash('sha256')
    .update(`${PIPELINE_VERSION}\n${model}\n${JSON.stringify(sections)}`)
    .digest('hex');

export const INGEST_FAILED_ON_OUR_SIDE =
  'Something went wrong on our side while reading this. Re-sync it to try again.';

export async function ingestSource(
  deps: IngestDependencies,
  job: { tenantId: string; sourceId: string },
  options: { isLastAttempt?: boolean } = {},
): Promise<IngestResult> {
  const { db } = deps;
  const { tenantId, sourceId } = job;
  const limits = deps.ingestLimits ?? INGEST_LIMITS;

  // 1. Claim the source, noting which revision of its content this read is for.
  const claimed = await withTenant(db, tenantId, async (tx) => {
    const [source] = await tx
      .select()
      .from(kbSources)
      .where(eq(kbSources.id, sourceId))
      .for('update');
    if (!source) return undefined;
    const busy =
      source.status === 'processing' &&
      Date.now() - source.updatedAt.getTime() < PROCESSING_TIMEOUT_MS;
    // Ready: nothing to do. Failed: the content needs fixing first (a re-sync sets it pending).
    if (busy || source.status === 'ready' || source.status === 'failed') return undefined;
    await tx.update(kbSources).set({ status: 'processing' }).where(eq(kbSources.id, sourceId));
    const blob = source.blobId
      ? (await tx.select().from(blobs).where(eq(blobs.id, source.blobId)))[0]
      : undefined;
    const pairs =
      source.kind === 'faq'
        ? await tx
            .select()
            .from(faqs)
            .where(eq(faqs.sourceId, sourceId))
            .orderBy(asc(faqs.createdAt), asc(faqs.id))
        : [];
    return { source, blob, pairs };
  });
  if (!claimed) return { status: 'skipped' };
  const { source, blob, pairs } = claimed;
  /** Every write below happens only while the content is still the revision read here. */
  const stillCurrent = and(eq(kbSources.id, sourceId), eq(kbSources.revision, source.revision));

  /** Ends the read as `failed`, with a message for the owner. */
  const fail = async (error: string): Promise<IngestResult> => {
    const [row] = await withTenant(db, tenantId, (tx) =>
      tx
        .update(kbSources)
        .set({ status: 'failed', error })
        .where(stillCurrent)
        .returning({ id: kbSources.id }),
    );
    if (!row) return { status: 'superseded' };
    deps.logger.warn({ source_id: sourceId, kind: source.kind }, 'a source could not be read');
    return { status: 'failed', error };
  };

  async function read(): Promise<IngestResult> {
    // 2. Extract.
    let sections: Section[];
    const stats: Record<string, number> = {};
    switch (source.kind) {
      case 'text':
        sections = textToSections(source.content ?? '', source.title);
        break;
      case 'faq':
        sections = pairs.map((p) => faqSection(p.question, p.answer, source.title));
        break;
      case 'file': {
        if (!blob) return fail('The uploaded file is missing. Upload it again.');
        const all = await extractFile(blob.content, source.fileName ?? source.title);
        sections = all.filter((s) => !s.unreadable);
        if (sections.length < all.length) {
          stats.unreadablePages = all.length - sections.length;
          if (sections.length === 0) return fail(GARBLED_PDF_MESSAGE);
        }
        break;
      }
      case 'website': {
        const crawl = await crawlSite(
          source.url!,
          deps.fetcher,
          deps.crawlLimits ?? DEFAULT_CRAWL_LIMITS,
        );
        sections = crawl.pages.flatMap((page) => page.sections);
        stats.pages = crawl.pages.length;
        stats.skippedPages = crawl.skipped.length;
        if (crawl.pages.length === 0) {
          return fail(
            crawl.skipped[0]
              ? `No page could be read: ${crawl.skipped[0].reason}.`
              : 'No page could be read.',
          );
        }
        break;
      }
    }
    if (sections.length === 0) {
      return fail(source.kind === 'faq' ? 'There are no Q&A pairs yet.' : 'No text was found.');
    }

    // 3. Unchanged content is never embedded twice.
    const embeddingModel = deps.llm.embeddingModelId(deps.embedding.model);
    const contentHash = hashOf(sections, embeddingModel);
    if (contentHash === source.contentHash && source.version > 0) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .update(kbSources)
          .set({ status: 'ready', error: null, lastSyncedAt: new Date() })
          .where(stillCurrent)
          .returning({ id: kbSources.id }),
      );
      return row ? { status: 'unchanged' } : { status: 'superseded' };
    }

    // 4. Cut, within the limits (EC-E18).
    const chunks = chunkSections(sections);
    if (chunks.length > limits.maxChunksPerSource) {
      return fail(
        `This source is too big (${chunks.length} pieces; the limit is ${limits.maxChunksPerSource}). Split it up.`,
      );
    }
    const others = await withTenant(db, tenantId, (tx) => chunkCount(tx, source.botId, sourceId));
    if (others + chunks.length > limits.maxChunksPerBot) {
      return fail(
        `The bot would have more than ${limits.maxChunksPerBot.toLocaleString('en-IN')} pieces of content. Remove some sources first.`,
      );
    }

    // 5. Embed, in batches. An outage throws, and the queue retries the whole source.
    const vectors: number[][] = [];
    let inputTokens = 0;
    let model = deps.embedding.model;
    const started = Date.now();
    for (let i = 0; i < chunks.length; i += limits.embedBatch) {
      const batch = chunks.slice(i, i + limits.embedBatch);
      const result = await deps.llm.embed({
        model: deps.embedding.model,
        input: batch.map(embeddingInput),
        dimensions: deps.embedding.dimensions,
        timeoutMs: deps.embedding.timeoutMs,
      });
      vectors.push(...result.vectors);
      inputTokens += result.usage.inputTokens;
      model = result.model;
    }

    // 6. Swap the new version in, all at once — unless the content moved on meanwhile.
    return withTenant(db, tenantId, async (tx) => {
      const [current] = await tx
        .select({ version: kbSources.version })
        .from(kbSources)
        .where(stillCurrent)
        .for('update');
      // The embedding was paid for either way.
      await tx.insert(llmRuns).values({
        tenantId,
        botId: source.botId,
        purpose: 'embed',
        provider: deps.llm.name,
        model,
        inputTokens,
        costMicroUsd:
          costMicroUsd(model, {
            inputTokens,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          }) ?? null,
        latencyMs: Date.now() - started,
        outcome: current ? 'replied' : 'discarded',
      });
      if (!current) return { status: 'superseded' as const };

      const version = current.version + 1;
      for (let i = 0; i < chunks.length; i += 500) {
        await tx.insert(kbChunks).values(
          chunks.slice(i, i + 500).map((chunk, j) => ({
            tenantId,
            botId: source.botId,
            sourceId,
            version,
            ordinal: i + j,
            titlePath: chunk.titlePath,
            content: chunk.content,
            url: chunk.url ?? null,
            page: chunk.page ?? null,
            tokenCount: chunk.tokenCount,
            isFaq: chunk.isFaq,
            embedding: vectors[i + j]!,
            embeddingModel,
          })),
        );
      }
      await tx
        .delete(kbChunks)
        .where(and(eq(kbChunks.sourceId, sourceId), ne(kbChunks.version, version)));
      await tx
        .update(kbSources)
        .set({
          status: 'ready',
          error: null,
          version,
          contentHash,
          lastSyncedAt: new Date(),
          stats: {
            ...stats,
            chunks: chunks.length,
            characters: chunks.reduce((n, c) => n + c.content.length, 0),
          },
        })
        .where(eq(kbSources.id, sourceId));
      return { status: 'ready' as const, chunks: chunks.length };
    });
  }

  try {
    return await read();
  } catch (err) {
    if (err instanceof ExtractError || err instanceof FetchRefusedError) return fail(err.message);
    if (isLlmError(err) && !err.retryable) {
      return fail(`The embedding service refused the content (${err.kind}).`);
    }
    if (!isLlmError(err) && options.isLastAttempt) {
      // A bug or a broken dependency, not the owner's content: say so, and keep the details.
      deps.logger.error({ err, source_id: sourceId }, 'reading a source failed');
      return fail(INGEST_FAILED_ON_OUR_SIDE);
    }
    // Back to pending, so the retry (or the reconciler) can claim it again.
    await withTenant(db, tenantId, (tx) =>
      tx.update(kbSources).set({ status: 'pending' }).where(stillCurrent),
    );
    throw err;
  }
}
