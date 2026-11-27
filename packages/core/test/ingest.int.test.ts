/**
 * A bot's content, from saving to searchable pieces (ARCHITECTURE §7): versions swap in at once
 * (EC-E14), unchanged content isn't embedded twice, a change made during a read is never lost,
 * limits hold (EC-E18), outages retry (EC-E15), and every piece belongs to one bot (T-41).
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { schema, withTenant } from '@replyo/db';
import { mockEmbedding, MockLlmProvider } from '@replyo/llm';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, quietLogger, type Harness } from '../../../test/harness.js';
import { createTestTenant } from '../../../test/tenants.js';
import {
  addFaqs,
  addFileSource,
  addTextSource,
  addWebsiteSource,
  createBot,
  createSafeFetcher,
  embeddingInput,
  INGEST_FAILED_ON_OUR_SIDE,
  INGEST_LIMITS,
  ingestSource,
  listSources,
  removeSource,
  resyncSource,
  type SourceError,
} from '../src/index.js';

let h: Harness;
let server: Server;
let base: string;
let port: number;
/** What the local "website" serves at `/`. */
let homePage = '';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../test/fixtures/knowledge/${name}`, import.meta.url));

beforeAll(async () => {
  h = await createHarness();
  server = createServer((req, res) => {
    if (req.url === '/') res.writeHead(200, { 'content-type': 'text/html' }).end(homePage);
    else res.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await h.close();
});

const article = (title: string, words: string) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${words} ${'More details about this topic for our customers. '.repeat(4)}</p></article></body></html>`;

const chunksOf = (tenantId: string, sourceId: string) =>
  withTenant(h.db, tenantId, (tx) =>
    tx
      .select()
      .from(schema.kbChunks)
      .where(eq(schema.kbChunks.sourceId, sourceId))
      .orderBy(schema.kbChunks.ordinal),
  );
const sourceOf = async (tenantId: string, sourceId: string) =>
  (
    await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.kbSources).where(eq(schema.kbSources.id, sourceId)),
    )
  )[0]!;
const embedRuns = (tenantId: string) =>
  withTenant(h.db, tenantId, (tx) =>
    tx.select().from(schema.llmRuns).where(eq(schema.llmRuns.purpose, 'embed')),
  );
const ingest = (tenantId: string, sourceId: string) => ingestSource(h.deps, { tenantId, sourceId });

describe('reading content', () => {
  it('saves, cuts and embeds a text source, and records what embedding cost', async () => {
    const tenantId = await createTestTenant(h.db);
    const source = await addTextSource(h.db, tenantId, tenantId, {
      title: 'Store policies',
      text: '# Delivery\nAcross India in 3-5 working days.\n# Returns\nWithin 7 days of delivery.',
    });
    expect(source).toMatchObject({ kind: 'text', status: 'pending', version: 0 });

    await expect(ingest(tenantId, source.id)).resolves.toEqual({ status: 'ready', chunks: 2 });
    const chunks = await chunksOf(tenantId, source.id);
    expect(chunks.map((c) => [c.titlePath, c.content])).toEqual([
      ['Store policies › Delivery', 'Across India in 3-5 working days.'],
      ['Store policies › Returns', 'Within 7 days of delivery.'],
    ]);
    expect(chunks[0]).toMatchObject({ version: 1, botId: tenantId, isFaq: false });
    expect(await sourceOf(tenantId, source.id)).toMatchObject({
      status: 'ready',
      version: 1,
      stats: expect.objectContaining({ chunks: 2 }) as unknown,
    });

    const [run] = await embedRuns(tenantId);
    expect(run).toMatchObject({ botId: tenantId, provider: 'mock', outcome: 'replied' });
    expect(run!.inputTokens).toBeGreaterThan(0);
  });

  it('embeds in batches, each piece with its own vector', async () => {
    const tenantId = await createTestTenant(h.db);
    const llm = new MockLlmProvider();
    const deps = { ...h.deps, llm, ingestLimits: { ...INGEST_LIMITS, embedBatch: 2 } };
    const source = await addTextSource(h.db, tenantId, tenantId, {
      title: 'Facts',
      text: [1, 2, 3, 4, 5].map((i) => `# Part ${i}\nFact number ${i}.`).join('\n'),
    });
    await expect(ingestSource(deps, { tenantId, sourceId: source.id })).resolves.toEqual({
      status: 'ready',
      chunks: 5,
    });
    expect(llm.embedRequests.map((r) => r.input.length)).toEqual([2, 2, 1]);
    for (const chunk of await chunksOf(tenantId, source.id)) {
      const expected = mockEmbedding(embeddingInput(chunk), 1536);
      const similarity = chunk.embedding.reduce((n, v, i) => n + v * expected[i]!, 0);
      expect(similarity).toBeCloseTo(1, 4);
    }
  });

  it('reads a website, noting where each piece came from; a re-sync costs nothing unless the site changed, and then the new version swaps in at once (EC-E14)', async () => {
    const tenantId = await createTestTenant(h.db);
    const llm = new MockLlmProvider();
    const local = {
      ...h.deps,
      llm,
      fetcher: createSafeFetcher({ allowAddress: (a) => a === '127.0.0.1', allowPorts: [port] }),
    };
    const job = { tenantId, sourceId: '' };
    homePage = article('Hours', 'We are open from 10 am to 8 pm.');
    job.sourceId = (await addWebsiteSource(h.db, tenantId, tenantId, { url: `${base}/` })).id;
    await expect(ingestSource(local, job)).resolves.toMatchObject({ status: 'ready' });
    const first = await chunksOf(tenantId, job.sourceId);
    expect(first[0]).toMatchObject({ url: `${base}/`, version: 1 });
    expect(first.map((c) => c.content).join(' ')).toContain('10 am to 8 pm');

    await resyncSource(h.db, tenantId, job.sourceId);
    const calls = llm.embedRequests.length;
    await expect(ingestSource(local, job)).resolves.toEqual({ status: 'unchanged' });
    expect(llm.embedRequests).toHaveLength(calls);

    homePage = article('Hours', 'We are open from 9 am to 9 pm, every day.');
    await resyncSource(h.db, tenantId, job.sourceId);
    await expect(ingestSource(local, job)).resolves.toMatchObject({ status: 'ready' });
    const after = await chunksOf(tenantId, job.sourceId);
    expect(after.every((c) => c.version === 2)).toBe(true);
    expect(after.map((c) => c.content).join(' ')).toContain('9 am to 9 pm');
    expect(after.map((c) => c.content).join(' ')).not.toContain('10 am to 8 pm');
    expect(await sourceOf(tenantId, job.sourceId)).toMatchObject({
      status: 'ready',
      version: 2,
      stats: expect.objectContaining({ pages: 1 }) as unknown,
    });
  });

  it("explains a website it isn't allowed to read", async () => {
    const tenantId = await createTestTenant(h.db);
    const source = await addWebsiteSource(h.db, tenantId, tenantId, { url: 'http://127.0.0.1/' });
    expect(await ingest(tenantId, source.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining("couldn't reach that address") as unknown,
    });
  });
});

describe('Q&A pairs', () => {
  it('keeps one Q&A source per bot; each pair is one piece, marked as a FAQ', async () => {
    const tenantId = await createTestTenant(h.db);
    const first = await addFaqs(h.db, tenantId, tenantId, [
      { question: 'Do you ship abroad?', answer: 'Not yet, only within India.' },
    ]);
    const second = await addFaqs(h.db, tenantId, tenantId, [
      { question: 'Is COD available?', answer: 'Yes, under Rs 5,000.' },
    ]);
    expect(second.id).toBe(first.id);
    await ingest(tenantId, first.id);
    const chunks = await chunksOf(tenantId, first.id);
    expect(chunks.map((c) => c.content)).toEqual([
      'Q: Do you ship abroad?\nA: Not yet, only within India.',
      'Q: Is COD available?\nA: Yes, under Rs 5,000.',
    ]);
    expect(chunks.every((c) => c.isFaq)).toBe(true);
  });

  it('never loses a pair added while the source is being read: the older read gives way', async () => {
    const tenantId = await createTestTenant(h.db);
    const source = await addFaqs(h.db, tenantId, tenantId, [{ question: 'Q1?', answer: 'A1.' }]);
    const job = { tenantId, sourceId: source.id };
    const slow = new MockLlmProvider();
    const embed = slow.embed.bind(slow);
    let raced = false;
    slow.embed = async (request) => {
      if (!raced) {
        raced = true;
        // While this read embeds, the owner adds a pair, and that change's own job runs first.
        await addFaqs(h.db, tenantId, tenantId, [{ question: 'Q2?', answer: 'A2.' }]);
        await expect(ingestSource(h.deps, job)).resolves.toEqual({ status: 'ready', chunks: 2 });
      }
      return embed(request);
    };

    await expect(ingestSource({ ...h.deps, llm: slow }, job)).resolves.toEqual({
      status: 'superseded',
    });
    const chunks = await chunksOf(tenantId, source.id);
    expect(chunks.map((c) => c.content)).toEqual(['Q: Q1?\nA: A1.', 'Q: Q2?\nA: A2.']);
    expect(await sourceOf(tenantId, source.id)).toMatchObject({ status: 'ready', revision: 2 });
    // Both reads were paid for; the older one is recorded as discarded.
    expect((await embedRuns(tenantId)).map((r) => r.outcome).sort()).toEqual([
      'discarded',
      'replied',
    ]);
  });
});

describe('files', () => {
  it('reads a PDF with page numbers, and stores the same file only once (EC-E13)', async () => {
    const tenantId = await createTestTenant(h.db);
    const pdf = fixture('clinic.pdf');
    const a = await addFileSource(h.db, tenantId, tenantId, {
      fileName: 'clinic.pdf',
      bytes: pdf,
    });
    const b = await addFileSource(h.db, tenantId, tenantId, { fileName: 'copy.pdf', bytes: pdf });
    expect(b.blobId).toBe(a.blobId);
    await ingest(tenantId, a.id);
    expect((await chunksOf(tenantId, a.id)).map((c) => c.page)).toEqual([1, 2]);

    // Removing one copy keeps the file; removing the last one deletes it.
    await removeSource(h.db, tenantId, a.id);
    expect(await chunksOf(tenantId, a.id)).toEqual([]);
    const blobs = () => withTenant(h.db, tenantId, (tx) => tx.select().from(schema.blobs));
    expect(await blobs()).toHaveLength(1);
    await removeSource(h.db, tenantId, b.id);
    expect(await blobs()).toHaveLength(0);
  });

  it('refuses unsupported files up front, and explains unreadable ones (EC-E08, EC-E11)', async () => {
    const tenantId = await createTestTenant(h.db);
    const err = await addFileSource(h.db, tenantId, tenantId, {
      fileName: 'photo.jpg',
      bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
    }).catch((e: unknown) => e as SourceError);
    expect(err).toMatchObject({ code: 'unsupported_file' });

    const scanned = await addFileSource(h.db, tenantId, tenantId, {
      fileName: 'scan.pdf',
      bytes: fixture('scanned.pdf'),
    });
    expect(await ingest(tenantId, scanned.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('scanned') as unknown,
    });
    expect(await sourceOf(tenantId, scanned.id)).toMatchObject({ status: 'failed' });
    // A failed source isn't read again until the owner re-syncs it.
    await expect(ingest(tenantId, scanned.id)).resolves.toEqual({ status: 'skipped' });
  });
});

describe('limits and failures', () => {
  it('refuses bad input, and stops at the per-source and per-bot limits (EC-E18)', async () => {
    const tenantId = await createTestTenant(h.db);
    const invalid = (work: Promise<unknown>) =>
      work.then(
        () => undefined,
        (e: unknown) => (e as SourceError).code,
      );
    expect(await invalid(addTextSource(h.db, tenantId, tenantId, { title: '', text: 'x' }))).toBe(
      'invalid_input',
    );
    expect(
      await invalid(
        addTextSource(h.db, tenantId, tenantId, { title: 'Big', text: 'x'.repeat(200_001) }),
      ),
    ).toBe('limit');

    const small = {
      ...h.deps,
      ingestLimits: { ...INGEST_LIMITS, maxChunksPerSource: 2, maxChunksPerBot: 3 },
    };
    const add = (title: string, text: string) =>
      addTextSource(h.db, tenantId, tenantId, { title, text });
    const two = '# One\nFirst part.\n# Two\nSecond part.';
    const a = await add('A', two);
    await expect(ingestSource(small, { tenantId, sourceId: a.id })).resolves.toEqual({
      status: 'ready',
      chunks: 2,
    });
    const b = await add('B', two);
    await expect(ingestSource(small, { tenantId, sourceId: b.id })).resolves.toEqual({
      status: 'failed',
      error: 'The bot would have more than 3 pieces of content. Remove some sources first.',
    });
    const c = await add('C', '# 1\nOne.\n# 2\nTwo.\n# 3\nThree.');
    expect((await ingestSource(small, { tenantId, sourceId: c.id })).error).toMatch(
      /too big \(3 pieces; the limit is 2\)/,
    );
  });

  it('puts the source back to pending when the embedding service is down, so it retries (EC-E15)', async () => {
    const tenantId = await createTestTenant(h.db);
    const flaky = new MockLlmProvider();
    flaky.failNext('server');
    const source = await addTextSource(h.db, tenantId, tenantId, { title: 'T', text: 'Hello.' });
    const job = { tenantId, sourceId: source.id };
    await expect(ingestSource({ ...h.deps, llm: flaky }, job)).rejects.toMatchObject({
      kind: 'server',
    });
    expect(await sourceOf(tenantId, source.id)).toMatchObject({ status: 'pending', version: 0 });
    await expect(ingestSource({ ...h.deps, llm: flaky }, job)).resolves.toMatchObject({
      status: 'ready',
    });
  });

  it('says when reading failed on our side, once the last retry has failed too', async () => {
    const tenantId = await createTestTenant(h.db);
    const broken = new MockLlmProvider();
    broken.embed = () => Promise.reject(new Error('a bug'));
    const errors: object[] = [];
    const deps = {
      ...h.deps,
      llm: broken,
      logger: { ...quietLogger, error: (obj: object) => void errors.push(obj) },
    };
    const source = await addTextSource(h.db, tenantId, tenantId, { title: 'T', text: 'Hello.' });
    const job = { tenantId, sourceId: source.id };
    await expect(ingestSource(deps, job)).rejects.toThrow('a bug');
    expect(await sourceOf(tenantId, source.id)).toMatchObject({ status: 'pending' });
    await expect(ingestSource(deps, job, { isLastAttempt: true })).resolves.toEqual({
      status: 'failed',
      error: INGEST_FAILED_ON_OUR_SIDE,
    });
    expect(errors).toHaveLength(1);
  });
});

describe('every piece belongs to one bot (T-41)', () => {
  it("keeps two bots' content apart within one account, and accounts apart", async () => {
    const tenantId = await createTestTenant(h.db);
    const other = await createBot(h.db, tenantId, { name: 'Other', template: 'qa' });
    const mine = await addTextSource(h.db, tenantId, tenantId, {
      title: 'Mine',
      text: 'Mine only.',
    });
    const theirs = await addTextSource(h.db, tenantId, other.id, {
      title: 'Theirs',
      text: 'Theirs.',
    });
    await ingest(tenantId, mine.id);
    await ingest(tenantId, theirs.id);
    expect((await chunksOf(tenantId, mine.id))[0]?.botId).toBe(tenantId);
    expect((await chunksOf(tenantId, theirs.id))[0]?.botId).toBe(other.id);
    expect((await listSources(h.db, tenantId, other.id)).map((s) => s.id)).toEqual([theirs.id]);

    const stranger = await createTestTenant(h.db);
    expect(await chunksOf(stranger, mine.id)).toEqual([]);
    expect(await ingest(stranger, mine.id)).toEqual({ status: 'skipped' });
  });
});
