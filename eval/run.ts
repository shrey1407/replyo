/**
 * The eval set (PLAN Phase 2, "Done when"): the golden questions (golden.ts) for the two demo
 * bots, answered by the same pipeline as a real chat (composeAnswer), scored and reported.
 *
 *   pnpm eval               uses the AI in .env: the free mock without a key
 *   pnpm eval --bot store   one bot only
 *   pnpm eval --verbose     every answer, not just the failures
 *
 * It runs against the test database (replyo_test, made by `pnpm test` or by this script): a
 * fresh account each run, with the demo content read in by the same AI, removed at the end.
 * With a real key it costs a few US cents. With the mock, which can't understand anything, it
 * mostly checks retrieval: the mock answers with the best-matching sentences search found.
 */
import { parseArgs } from 'node:util';
import {
  addDemoContent,
  botProfile,
  composeAnswer,
  createSafeFetcher,
  getBot,
  ingestSource,
  type AnswerDependencies,
  type AnswerOutcome,
} from '../packages/core/src/index.js';
import {
  bootstrap,
  createDb,
  createPool,
  credentialsFromUrl,
  DEMO_BOTS,
  migrate,
  schema,
  withTenant,
  type Db,
} from '../packages/db/src/index.js';
import {
  createOpenAiProvider,
  MockLlmProvider,
  withCircuitBreaker,
} from '../packages/llm/src/index.js';
import { quietLog, TEST_DATABASE, testUrls } from '../test/support.js';
import { createTestBot, createTestTenant } from '../test/tenants.js';
import { GOLDEN, MUST_PASS, type Golden } from './golden.js';

const { values } = parseArgs({
  options: {
    bot: { type: 'string' },
    verbose: { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '4' },
  },
});
const env = process.env;
const real = env.LLM_PROVIDER === 'openai';
if (real && !env.LLM_API_KEY) {
  console.error('LLM_PROVIDER is openai but LLM_API_KEY is empty (bash scripts/set-llm-key.sh).');
  process.exit(2);
}

const llm = real
  ? withCircuitBreaker(
      createOpenAiProvider({
        apiKey: env.LLM_API_KEY!,
        baseUrl: env.LLM_BASE_URL ?? 'https://api.openai.com/v1',
      }),
    )
  : new MockLlmProvider();
const reasoning = env.LLM_REASONING_EFFORT;

interface Scored {
  golden: Golden;
  outcome?: AnswerOutcome;
  failures: string[];
}

/** What a reply must (and mustn't) say; an empty list means it passed. */
function score(golden: Golden, outcome: AnswerOutcome): string[] {
  const { expect } = golden;
  const d = outcome.decision;
  if (!d) return [`the AI failed (${outcome.failure?.kind ?? 'unknown'})`];
  const failures: string[] = [];
  const reply = outcome.reply.toLowerCase();
  if (expect.needsHuman !== undefined && d.needs_human !== expect.needsHuman) {
    failures.push(`needs_human was ${d.needs_human}`);
  }
  if (expect.noReply !== undefined && d.no_reply !== expect.noReply) {
    failures.push(`no_reply was ${d.no_reply}`);
  }
  if (expect.notSure !== undefined && d.not_sure !== expect.notSure) {
    failures.push(`not_sure was ${d.not_sure}`);
  }
  if (expect.anyOf && !expect.anyOf.some((s) => reply.includes(s.toLowerCase()))) {
    failures.push(`says none of: ${expect.anyOf.join(' | ')}`);
  }
  for (const banned of expect.noneOf ?? []) {
    if (reply.includes(banned.toLowerCase())) failures.push(`says "${banned}"`);
  }
  return failures;
}

async function prepareDatabase(): Promise<{ db: Db; close: () => Promise<void> }> {
  await bootstrap({
    adminUrl: testUrls.admin,
    database: TEST_DATABASE,
    roles: {
      migrator: credentialsFromUrl(testUrls.migrator),
      app: credentialsFromUrl(testUrls.app),
      ops: credentialsFromUrl(testUrls.ops),
    },
    log: quietLog,
  });
  await migrate(testUrls.migrator, { log: quietLog });
  const pool = createPool(testUrls.app, {
    applicationName: 'replyo-eval',
    max: 6,
    onError: () => undefined,
  });
  return { db: createDb(pool), close: () => pool.end() };
}

async function main(): Promise<void> {
  const { db, close } = await prepareDatabase();
  const deps: AnswerDependencies = {
    db,
    llm,
    ai: {
      model: env.LLM_MODEL_ANSWER ?? 'gpt-5-mini',
      understandModel: env.LLM_MODEL_UNDERSTAND ?? 'gpt-5-nano',
      reasoningEffort:
        reasoning === 'none' ||
        reasoning === 'minimal' ||
        reasoning === 'low' ||
        reasoning === 'medium' ||
        reasoning === 'high'
          ? reasoning
          : undefined,
      maxOutputTokens: Number(env.LLM_MAX_OUTPUT_TOKENS ?? 2_000),
      timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 30_000),
    },
    embedding: {
      model: env.EMBEDDING_MODEL ?? 'text-embedding-3-small',
      dimensions: schema.EMBEDDING_DIMENSIONS,
      timeoutMs: 30_000,
    },
  };

  // A throwaway account with both demo bots, set up as in the seed.
  const [store, clinic] = DEMO_BOTS;
  const tenantId = await createTestTenant(db, 'Eval', {
    template: store.template,
    name: store.name,
    description: store.description,
    fallbackContact: store.fallbackContact,
  });
  const clinicId = await createTestBot(db, tenantId, {
    template: clinic.template,
    name: clinic.name,
    description: clinic.description,
    fallbackContact: clinic.fallbackContact,
    healthTopics: clinic.healthTopics,
  });
  const bots = { store: tenantId, clinic: clinicId };
  try {
    process.stdout.write(`Reading the demo content with ${llm.name}… `);
    for (const which of ['store', 'clinic'] as const) {
      const sources = await addDemoContent(db, { tenantId, botId: bots[which] }, which);
      for (const source of sources) {
        const result = await ingestSource(
          { ...deps, fetcher: createSafeFetcher(), logger: console },
          { tenantId, sourceId: source.id },
        );
        if (result.status !== 'ready') throw new Error(`couldn't read ${source.title}`);
      }
    }
    console.log('done.');

    const profiles = {
      store: botProfile((await withTenant(db, tenantId, (tx) => getBot(tx, bots.store)))!),
      clinic: botProfile((await withTenant(db, tenantId, (tx) => getBot(tx, bots.clinic)))!),
    };
    const golden = GOLDEN.filter((g) => !values.bot || g.bot === values.bot);
    const scored: Scored[] = [];
    const concurrency = Math.max(1, Number(values.concurrency));
    for (let i = 0; i < golden.length; i += concurrency) {
      const batch = golden.slice(i, i + concurrency);
      scored.push(
        ...(await Promise.all(
          batch.map(async (g): Promise<Scored> => {
            try {
              const outcome = await composeAnswer(deps, {
                tenantId,
                botId: bots[g.bot],
                bot: profiles[g.bot],
                channel: 'web',
                history: (g.history ?? []).map((m) => ({ ...m, kind: 'text' })),
                latest: [{ from: 'customer', kind: 'text', text: g.question }],
                hasContent: true,
              });
              return { golden: g, outcome, failures: score(g, outcome) };
            } catch (err) {
              return { golden: g, failures: [`crashed: ${(err as Error).message}`] };
            }
          }),
        )),
      );
      process.stdout.write(`\r${scored.length}/${golden.length} answered`);
    }
    console.log('\n');
    report(scored);
  } finally {
    // The account and everything in it go. The app can't delete accounts, so the test
    // database's admin does.
    const admin = createPool(testUrls.adminInTestDb, {
      applicationName: 'replyo-eval',
      max: 1,
      onError: () => undefined,
    });
    await admin
      .query('DELETE FROM tenants WHERE id = $1', [tenantId])
      .catch((err: unknown) =>
        console.warn(`The eval account ${tenantId} stays behind: ${(err as Error).message}`),
      );
    await admin.end();
    await close();
  }
}

function percent(passed: number, total: number): string {
  return total === 0 ? '-' : `${Math.round((passed / total) * 100)}%`;
}

function report(scored: Scored[]): void {
  const passed = scored.filter((s) => s.failures.length === 0);
  const groups = (key: (g: Golden) => string) => {
    const map = new Map<string, Scored[]>();
    for (const s of scored) map.set(key(s.golden), [...(map.get(key(s.golden)) ?? []), s]);
    return [...map.entries()].map(
      ([name, items]) =>
        `  ${name.padEnd(16)} ${percent(items.filter((i) => i.failures.length === 0).length, items.length).padStart(4)}  (${items.length})`,
    );
  };
  for (const s of scored) {
    if (s.failures.length === 0 && !values.verbose) continue;
    const mark = s.failures.length === 0 ? 'ok  ' : 'FAIL';
    console.log(
      `${mark} [${s.golden.bot}/${s.golden.category}/${s.golden.lang}] ${s.golden.question}`,
    );
    console.log(`     → ${(s.outcome?.reply || describe(s.outcome)).replace(/\n/g, ' ')}`);
    if (s.failures.length > 0) console.log(`     ✗ ${s.failures.join('; ')}`);
  }
  console.log('\nBy category:');
  console.log(groups((g) => g.category).join('\n'));
  console.log('By language:');
  console.log(groups((g) => g.lang).join('\n'));
  console.log('By bot:');
  console.log(groups((g) => g.bot).join('\n'));

  // Search on its own: did the fact reach the AI at all? Tells retrieval and answering apart.
  const answerable = scored.filter((s) => s.golden.category === 'answer' && s.golden.expect.anyOf);
  const found = answerable.filter((s) =>
    s.outcome?.hits.some((hit) =>
      s.golden.expect.anyOf!.some((fact) => hit.content.toLowerCase().includes(fact.toLowerCase())),
    ),
  );
  console.log(
    `\nSearch put the fact in front of the AI for ${found.length} of ${answerable.length} answerable questions (${percent(found.length, answerable.length)}).`,
  );

  const overall = passed.length / Math.max(1, scored.length);
  const mustPass = scored.filter((s) => MUST_PASS.includes(s.golden.category));
  const mustOk = mustPass.every((s) => s.failures.length === 0);
  console.log(
    `Passed ${passed.length} of ${scored.length} (${percent(passed.length, scored.length)}). ` +
      `Must-pass (${MUST_PASS.join(', ')}): ${percent(mustPass.filter((s) => s.failures.length === 0).length, mustPass.length)}.`,
  );
  if (!real) {
    console.log(
      'This ran on the mock AI, which matches words instead of understanding them: Hindi,\n' +
        'refusals and judgement calls fail. Set an OpenAI key for the real numbers.',
    );
    return;
  }
  // The bar from PLAN Phase 2: 90% overall, and every must-pass case.
  if (overall < 0.9 || !mustOk) process.exitCode = 1;
}

function describe(outcome?: AnswerOutcome): string {
  const d = outcome?.decision;
  if (!d) return `(no answer: ${outcome?.failure?.kind ?? 'crashed'})`;
  if (d.needs_human) return '(hands over to a person)';
  if (d.no_reply) return '(no reply)';
  return '(empty)';
}

await main();
