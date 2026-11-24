import { withTenant, type Db } from '@replyo/db';
import {
  LlmError,
  NO_USAGE,
  type LlmProvider,
  type LlmUsage,
  type ReasoningEffort,
} from '@replyo/llm';
import { searchConfidence, searchKnowledge, type SearchHit } from '../knowledge/search.js';
import * as texts from '../texts.js';
import {
  conversationTurns,
  REPLY_OUTPUT,
  ReplyDecision,
  systemPrompt,
  UNDERSTAND_OUTPUT,
  Understanding,
  understandPrompt,
  type BotProfile,
  type ChannelType,
  type PromptMessage,
  type ReferencePiece,
} from './prompt.js';

/**
 * Answering one message from a bot's content (ARCHITECTURE §6, D-012):
 * 1. understand — a small model describes the message and writes a standalone English search
 *    query ("aur blue mein?" → "blue kurta price");
 * 2. search — hybrid search over the bot's own content (§7);
 * 3. answer — the main model replies from what search found, says which pieces it used, and
 *    says so when it isn't sure;
 * 4. post-process — links only to places the bot's own content mentions; a "More:" link to the
 *    page the answer came from.
 * Used by the AI turn, the `ask` command and the eval set, so all three behave the same.
 */

export interface AiSettings {
  model: string;
  /** The small model for the understand step (D-012); the answer model when unset. */
  understandModel?: string;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface AnswerDependencies {
  db: Db;
  llm: LlmProvider;
  ai: AiSettings;
  embedding: { model: string; dimensions: number; timeoutMs: number };
}

export interface AnswerInput {
  tenantId: string;
  botId: string;
  bot: BotProfile;
  channel: ChannelType;
  /** Earlier messages and the unanswered ones, with sensitive numbers already removed. */
  history: PromptMessage[];
  latest: PromptMessage[];
  /** Whether the bot has content. Without any, there's nothing to search or understand for. */
  hasContent: boolean;
}

/** One model call, for `llm_runs`. */
export interface ModelCall {
  purpose: 'understand' | 'embed' | 'reply';
  model: string;
  usage: LlmUsage;
  latencyMs: number;
  /** Set when the call failed or its answer was unusable. */
  errorCode?: string;
}

export interface AnswerSource {
  title: string;
  url?: string;
  page?: number;
}

export interface AnswerOutcome {
  understanding?: Understanding;
  queryEmbedding?: { vector: number[]; model: string };
  hits: SearchHit[];
  confidence: number | null;
  decision?: ReplyDecision;
  failure?: LlmError;
  /** The reply in plain text, links checked and a "More:" link added. Empty without one. */
  reply: string;
  /** The pieces of content the reply used. */
  sources: AnswerSource[];
  calls: ModelCall[];
}

const UNDERSTAND_HISTORY = 6;
/** The understand step's JSON is small; this leaves a reasoning model room to think a little. */
const UNDERSTAND_MAX_OUTPUT_TOKENS = 600;

const decided = (fields: Partial<ReplyDecision>): ReplyDecision => ({
  reply: '',
  no_reply: false,
  needs_human: false,
  not_sure: false,
  sources: [],
  ...fields,
});

const failureOf = (err: unknown) =>
  err instanceof LlmError ? err : new LlmError('network', 'unexpected LLM failure');

async function understand(
  deps: AnswerDependencies,
  input: AnswerInput,
  calls: ModelCall[],
): Promise<Understanding | undefined> {
  const model = deps.ai.understandModel ?? deps.ai.model;
  const started = Date.now();
  try {
    const result = await deps.llm.complete({
      model,
      reasoningEffort: deps.ai.reasoningEffort,
      maxOutputTokens: UNDERSTAND_MAX_OUTPUT_TOKENS,
      timeoutMs: deps.ai.timeoutMs,
      output: UNDERSTAND_OUTPUT,
      system: understandPrompt(input.bot.name),
      messages: conversationTurns(input.history.slice(-UNDERSTAND_HISTORY), input.latest),
    });
    const parsed = Understanding.safeParse(result.json);
    calls.push({
      purpose: 'understand',
      model: result.model,
      usage: result.usage,
      latencyMs: result.latencyMs,
      ...(parsed.success ? {} : { errorCode: 'invalid_output' }),
    });
    return parsed.success ? parsed.data : undefined;
  } catch (err) {
    // Not fatal: search with the person's own words instead.
    calls.push({
      purpose: 'understand',
      model,
      usage: NO_USAGE,
      latencyMs: Date.now() - started,
      errorCode: failureOf(err).kind,
    });
    return undefined;
  }
}

async function embedQuery(
  deps: AnswerDependencies,
  query: string,
  calls: ModelCall[],
): Promise<{ vector: number[]; model: string } | undefined> {
  const started = Date.now();
  try {
    const result = await deps.llm.embed({
      model: deps.embedding.model,
      input: [query.slice(0, 2_000)],
      dimensions: deps.embedding.dimensions,
      timeoutMs: deps.embedding.timeoutMs,
    });
    calls.push({
      purpose: 'embed',
      model: result.model,
      usage: { ...NO_USAGE, inputTokens: result.usage.inputTokens },
      latencyMs: result.latencyMs,
    });
    return {
      vector: result.vectors[0]!,
      model: deps.llm.embeddingModelId(deps.embedding.model),
    };
  } catch (err) {
    // Not fatal: keyword search still runs.
    calls.push({
      purpose: 'embed',
      model: deps.embedding.model,
      usage: NO_USAGE,
      latencyMs: Date.now() - started,
      errorCode: failureOf(err).kind,
    });
    return undefined;
  }
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;
const DOMAIN_PATTERN = /\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\b/gi;
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
};

/** Every domain the bot's own words mention: in its content, its profile, its contact. */
function allowedHosts(texts: string[]): Set<string> {
  const hosts = new Set<string>();
  for (const text of texts) {
    for (const domain of text.toLowerCase().match(DOMAIN_PATTERN) ?? []) {
      hosts.add(domain.replace(/^www\./, ''));
    }
  }
  return hosts;
}

/** Links to anywhere else are dropped: the model must not send people to made-up places. */
export function keepAllowedLinks(reply: string, allowed: Set<string>): string {
  return reply
    .replace(URL_PATTERN, (url) => {
      // A sentence's full stop or comma after a link isn't part of it.
      const end = /[.,;:!?]+$/.exec(url)?.[0] ?? '';
      const host = hostOf(url.slice(0, url.length - end.length));
      const ok = host && [...allowed].some((h) => host === h || host.endsWith(`.${h}`));
      return ok ? url : end;
    })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,!?])/g, '$1')
    .trim();
}

/** The reply as it will be sent, and the pieces it used. */
function finish(outcome: AnswerOutcome, input: AnswerInput): void {
  const decision = outcome.decision!;
  const cited = [
    ...new Set(
      decision.sources
        .map((label) => /^K(\d+)$/.exec(label.trim()))
        .map((match) => (match ? outcome.hits[Number(match[1]) - 1] : undefined))
        .filter((hit): hit is SearchHit => hit !== undefined),
    ),
  ];
  outcome.sources = cited.map((hit) => ({
    title: hit.sourceTitle,
    ...(hit.url ? { url: hit.url } : {}),
    ...(hit.page ? { page: hit.page } : {}),
  }));
  const allowed = allowedHosts([
    ...outcome.hits.flatMap((hit) => [hit.url ?? '', hit.content]),
    input.bot.description ?? '',
    input.bot.instructions ?? '',
    input.bot.fallbackContact ?? '',
  ]);
  let reply = keepAllowedLinks(decision.reply, allowed);
  // Where to read more: the web page the answer came from.
  const page = cited.find((hit) => hit.url)?.url;
  if (page && !decision.not_sure && !reply.includes(page)) {
    const lang = outcome.understanding?.language === 'hi' || input.bot.language === 'hi';
    reply = `${reply}\n${texts.moreLinkLabel(lang ? 'hi' : 'en')} ${page}`;
  }
  outcome.reply = reply;
}

export async function composeAnswer(
  deps: AnswerDependencies,
  input: AnswerInput,
): Promise<AnswerOutcome> {
  const outcome: AnswerOutcome = { hits: [], confidence: null, reply: '', sources: [], calls: [] };
  const latestText = input.latest
    .map((m) => m.text ?? '')
    .join('\n')
    .trim();
  let reference: ReferencePiece[] | undefined;

  if (input.hasContent) {
    const understanding = await understand(deps, input, outcome.calls);
    if (understanding) outcome.understanding = understanding;
    // Fast paths (§6, step 5): no search and no answer call.
    if (understanding?.wants_human) {
      outcome.decision = decided({ needs_human: true });
      return outcome;
    }
    if (understanding?.intent === 'thanks') {
      outcome.decision = decided({ no_reply: true });
      return outcome;
    }
    // Greetings need no search.
    if (understanding?.intent !== 'greeting') {
      const query = understanding?.search_query_en.trim() || latestText;
      const embedding = await embedQuery(deps, query, outcome.calls);
      if (embedding) outcome.queryEmbedding = embedding;
      outcome.hits = await withTenant(deps.db, input.tenantId, (tx) =>
        searchKnowledge(tx, {
          botId: input.botId,
          embedding,
          keywords: `${query}\n${latestText}`,
        }),
      );
      outcome.confidence = searchConfidence(outcome.hits);
      reference = outcome.hits.map((hit, i) => ({
        label: `K${i + 1}`,
        titlePath: hit.titlePath,
        sourceTitle: hit.sourceTitle,
        page: hit.page,
        content: hit.content,
      }));
    }
  }

  const started = Date.now();
  try {
    const result = await deps.llm.complete({
      model: deps.ai.model,
      reasoningEffort: deps.ai.reasoningEffort,
      maxOutputTokens: deps.ai.maxOutputTokens,
      timeoutMs: deps.ai.timeoutMs,
      output: REPLY_OUTPUT,
      system: systemPrompt(input.bot, input.channel, reference),
      messages: conversationTurns(input.history, input.latest),
    });
    const parsed = ReplyDecision.safeParse(result.json);
    if (!parsed.success) {
      outcome.failure = new LlmError('invalid_output', 'the reply had the wrong shape');
    } else if (!parsed.data.no_reply && !parsed.data.needs_human && !parsed.data.reply.trim()) {
      outcome.failure = new LlmError('invalid_output', 'the reply was empty');
    } else {
      outcome.decision = parsed.data;
    }
    outcome.calls.push({
      purpose: 'reply',
      model: result.model,
      usage: result.usage,
      latencyMs: result.latencyMs,
      ...(outcome.failure ? { errorCode: outcome.failure.kind } : {}),
    });
  } catch (err) {
    outcome.failure = failureOf(err);
    outcome.calls.push({
      purpose: 'reply',
      model: deps.ai.model,
      usage: NO_USAGE,
      latencyMs: Date.now() - started,
      errorCode: outcome.failure.kind,
    });
  }
  if (outcome.decision && !outcome.decision.no_reply && !outcome.decision.needs_human) {
    finish(outcome, input);
  }
  return outcome;
}
