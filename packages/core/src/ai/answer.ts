import { withTenant, type Db } from '@replyo/db';
import {
  LlmError,
  NO_USAGE,
  type LlmMessage,
  type LlmProvider,
  type LlmUsage,
  type ReasoningEffort,
} from '@replyo/llm';
import type { BotSkills } from '../bots.js';
import type { HandoffReason } from '../skills/handoff.js';
import { searchConfidence, searchKnowledge, type SearchHit } from '../knowledge/search.js';
import { clockLine } from '../bookings/time.js';
import type { ToolChat, TurnEffects } from '../skills/tool.js';
import type { Toolbox, ToolSession } from '../skills/toolbox.js';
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
 *
 * With tools (Phase 5, ARCHITECTURE §6 "Tools"), step 3 is a loop: the model either answers or
 * asks for tools; Replyo runs them and hands the results back — at most 3 rounds, within 20 s.
 * An invalid call goes back to the model once; a second one ends in the fallback.
 */

/** Rounds in which the model may call tools; the next call must answer (EC-D11). */
export const TOOL_ROUNDS = 3;
/** The answer step's time, tool rounds included (ARCHITECTURE §6, step 7). */
export const ANSWER_BUDGET_MS = 20_000;
/** Calls the model may ask for at once; more get a refusal. */
const CALLS_PER_ROUND = 4;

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
  /** Tools (Phase 5). Without them, the AI only answers from content, as in Phase 2. */
  tools?: Toolbox;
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
  /** The bot's skills: which tools it gets (D-050). The profile's, when missing. */
  skills?: BotSkills;
  /** The chat, for tools that act for the customer. Absent in `replyo ask` and the eval. */
  chat?: ToolChat;
  /**
   * A draft for the team (the inbox's AI draft), which a person checks and sends: it always
   * gets a reply, so the understand step's shortcuts (asked for a person, angry, thanks) are
   * skipped and the prompt says it's a draft. Its caller gives it no tools: a draft never acts.
   */
  draft?: boolean;
}

/** One model call, for `llm_runs`. */
export interface ModelCall {
  purpose: 'understand' | 'embed' | 'reply';
  model: string;
  usage: LlmUsage;
  latencyMs: number;
  /** Set when the call failed or its answer was unusable. */
  errorCode?: string;
  /** The model asked for tools instead of answering: a step towards the reply, not one. */
  toolRound?: true;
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
  /** What the tools decided (a handoff, a phone to share…), when the bot has tools. */
  effects?: TurnEffects;
  /** Why the answer hands over, when it does (Phase 5's handoff triggers). */
  handoffReason?: HandoffReason;
  /**
   * Someone may be in danger right now, said by either AI step (D-120). Whatever is sent then
   * starts with code's own 112/108 line (texts.emergencyFirst); on a bot with a person behind
   * it, the chat is handed over too.
   */
  emergency?: boolean;
}

const UNDERSTAND_HISTORY = 6;
/** The understand step's JSON is small; this leaves a reasoning model room to think a little. */
const UNDERSTAND_MAX_OUTPUT_TOKENS = 600;

const decided = (fields: Partial<ReplyDecision>): ReplyDecision => ({
  reply: '',
  no_reply: false,
  needs_human: false,
  emergency: false,
  not_sure: false,
  sources: [],
  ...fields,
});

const failureOf = (err: unknown) =>
  err instanceof LlmError ? err : new LlmError('network', 'unexpected LLM failure');

/** A failed call, for `llm_runs`: with what it was billed when the provider answered anyway. */
const failedCall = (
  purpose: ModelCall['purpose'],
  model: string,
  failure: LlmError,
  latencyMs: number,
): ModelCall => ({
  purpose,
  model: failure.model ?? model,
  usage: failure.usage ?? NO_USAGE,
  latencyMs,
  errorCode: failure.kind,
});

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
    calls.push(failedCall('understand', model, failureOf(err), Date.now() - started));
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
    calls.push(failedCall('embed', deps.embedding.model, failureOf(err), Date.now() - started));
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
/** File endings no one needs in "From: clinic-guide". */
const FILE_ENDING = /\.(?:pdf|docx?|csv|txt|md|markdown)$/i;
const LABEL_MAX = 120;
const shortLabel = (text: string) =>
  text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX - 1).trimEnd()}…` : text;

/**
 * What a customer sees under an answer (D-121): the question a Q&A pair answers ("Do you ship
 * abroad?") instead of "Q&A pairs", a web page's own title instead of the site's address, a
 * file's name without ".pdf". A text keeps the title its owner gave it.
 */
export function sourceLabel(
  hit: Pick<SearchHit, 'sourceKind' | 'sourceTitle' | 'titlePath' | 'content' | 'isFaq'>,
): string {
  if (hit.isFaq) {
    const question = /^Q: (.+)$/m.exec(hit.content)?.[1]?.trim();
    if (question) return shortLabel(question);
  }
  if (hit.sourceKind === 'website') {
    // The page's title is the first heading; "Gift wrapping | Kurta Corner" loses the site name.
    const page = hit.titlePath.split(' › ')[0]?.split(' | ')[0]?.trim();
    if (page) return shortLabel(page);
  }
  if (hit.sourceKind === 'file') {
    const name = hit.sourceTitle.replace(FILE_ENDING, '').trim();
    if (name) return shortLabel(name);
  }
  return shortLabel(hit.sourceTitle);
}

function finish(outcome: AnswerOutcome, input: AnswerInput, toolResults: string[]): void {
  const decision = outcome.decision!;
  const cited = [
    ...new Set(
      decision.sources
        .map((label) => /^K(\d+)$/.exec(label.trim()))
        .map((match) => (match ? outcome.hits[Number(match[1]) - 1] : undefined))
        .filter((hit): hit is SearchHit => hit !== undefined),
    ),
  ];
  // "From: …" under the answer (D-121): what a customer recognises, each once. None under an
  // "I'm not sure": that answer didn't come from anywhere.
  const seen = new Set<string>();
  outcome.sources = decision.not_sure
    ? []
    : cited.flatMap((hit) => {
        const source: AnswerSource = {
          title: sourceLabel(hit),
          ...(hit.url ? { url: hit.url } : {}),
          ...(hit.page ? { page: hit.page } : {}),
        };
        const key = `${source.title}\n${source.url ?? ''}\n${source.page ?? ''}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [source];
      });
  const allowed = allowedHosts([
    ...outcome.hits.flatMap((hit) => [hit.url ?? '', hit.content]),
    input.bot.description ?? '',
    input.bot.instructions ?? '',
    input.bot.fallbackContact ?? '',
    // Links a tool returned (a tracking page, a product) are the business's own data.
    ...toolResults,
  ]);
  let reply = keepAllowedLinks(decision.reply, allowed);
  // Where to read more: the web page the answer came from. Not in the web chat, where the
  // "From:" label under the answer already links that page (D-121).
  const page = cited.find((hit) => hit.url)?.url;
  if (page && input.channel !== 'web' && !decision.not_sure && !reply.includes(page)) {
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
    // Before the fast paths: "my father fainted, get me a person" never reaches the answer step.
    if (understanding?.emergency) outcome.emergency = true;
    // Fast paths (§6, step 5): no search and no answer call.
    if (understanding?.wants_human && !input.draft) {
      outcome.decision = decided({ needs_human: true });
      outcome.handoffReason = 'asked';
      return outcome;
    }
    // An angry person gets a person, when the bot has one (a handoff trigger, D-086).
    if (understanding?.angry && input.bot.handoff && !input.draft) {
      outcome.decision = decided({ needs_human: true });
      outcome.handoffReason = 'angry';
      return outcome;
    }
    if (understanding?.intent === 'thanks' && !input.draft) {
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

  const session = deps.tools
    ? await deps.tools.open(deps.db, {
        tenantId: input.tenantId,
        botId: input.botId,
        botName: input.bot.name,
        skills: input.skills ?? input.bot.skills ?? { handoff: input.bot.handoff },
        ...(input.chat ? { chat: input.chat } : {}),
      })
    : undefined;
  if (session) outcome.effects = session.effects;
  const toolResults = await answerWithTools(deps, input, outcome, reference, session);
  // Read before a handoff replaces the decision below, which would forget it.
  if (outcome.decision?.emergency) outcome.emergency = true;

  // handoff_to_human asked for a person: that decision stands, whatever the model wrote after.
  if (session?.effects.handoff) {
    outcome.decision = decided({ needs_human: true });
    delete outcome.failure;
  }
  if (outcome.decision?.needs_human) outcome.handoffReason ??= 'ai';
  if (outcome.decision && !outcome.decision.no_reply && !outcome.decision.needs_human) {
    finish(outcome, input, toolResults);
  }
  return outcome;
}

/**
 * The answer, with tool rounds when the bot has tools: the model answers, or asks for tools;
 * their results go back to it, until it answers or the limits are reached. Returns what the
 * tools said (for the link check).
 */
async function answerWithTools(
  deps: AnswerDependencies,
  input: AnswerInput,
  outcome: AnswerOutcome,
  reference: ReferencePiece[] | undefined,
  session: ToolSession | undefined,
): Promise<string[]> {
  const definitions = session?.definitions ?? [];
  const messages: LlmMessage[] = conversationTurns(input.history, input.latest);
  // Bookings need today's date: "kal shaam" is a date only once the AI knows what today is.
  const clock =
    session && definitions.some((d) => d.name === 'find_booking_slots')
      ? clockLine(new Date(), session.timezone)
      : undefined;
  const system = systemPrompt(
    input.bot,
    input.channel,
    reference,
    definitions.map((d) => d.name),
    { draft: input.draft === true, ...(clock ? { now: clock } : {}) },
  );
  const deadline = Date.now() + ANSWER_BUDGET_MS;
  const toolResults: string[] = [];
  let invalidCalls = 0;

  for (let round = 0; ; round += 1) {
    const mayCall = definitions.length > 0 && round < TOOL_ROUNDS;
    const started = Date.now();
    const remaining = deadline - started;
    if (remaining <= 0) {
      outcome.failure = new LlmError('timeout', 'the answer took too long');
      return toolResults;
    }
    const failed = (failure: LlmError, call?: Omit<ModelCall, 'errorCode'>) => {
      outcome.failure = failure;
      outcome.calls.push(
        call
          ? { ...call, errorCode: failure.kind }
          : failedCall('reply', deps.ai.model, failure, Date.now() - started),
      );
      return toolResults;
    };

    let result;
    try {
      result = await deps.llm.complete({
        model: deps.ai.model,
        reasoningEffort: deps.ai.reasoningEffort,
        maxOutputTokens: deps.ai.maxOutputTokens,
        timeoutMs: Math.min(deps.ai.timeoutMs, remaining),
        output: REPLY_OUTPUT,
        system,
        // A copy per call: the next round adds to the list, and a recorded request must not change.
        messages: [...messages],
        ...(definitions.length > 0
          ? { tools: definitions, toolChoice: mayCall ? ('auto' as const) : ('none' as const) }
          : {}),
      });
    } catch (err) {
      return failed(failureOf(err));
    }
    const call = {
      purpose: 'reply' as const,
      model: result.model,
      usage: result.usage,
      latencyMs: result.latencyMs,
    };

    if (result.toolCalls?.length) {
      // More rounds than allowed, or tools asked of a bot without any (EC-D11).
      if (!mayCall || !session) {
        return failed(new LlmError('invalid_output', 'the model kept calling tools'), call);
      }
      outcome.calls.push({ ...call, toolRound: true });
      messages.push({ role: 'assistant', content: '', toolCalls: result.toolCalls });
      for (const [i, toolCall] of result.toolCalls.entries()) {
        if (i >= CALLS_PER_ROUND) {
          messages.push({
            role: 'tool',
            toolCallId: toolCall.id,
            content: JSON.stringify({ error: 'too_many_calls_at_once' }),
          });
          continue;
        }
        const run = await session.run(toolCall, deadline);
        if (run.outcome === 'invalid') invalidCalls += 1;
        toolResults.push(run.content);
        messages.push({ role: 'tool', toolCallId: toolCall.id, content: run.content });
      }
      // An invalid call goes back to the model once; the second ends in the fallback (EC-D10).
      if (invalidCalls >= 2) {
        outcome.failure = new LlmError('invalid_output', 'the model made invalid tool calls');
        return toolResults;
      }
      continue;
    }

    const parsed = ReplyDecision.safeParse(result.json);
    if (!parsed.success) {
      return failed(new LlmError('invalid_output', 'the reply had the wrong shape'), call);
    }
    if (!parsed.data.no_reply && !parsed.data.needs_human && !parsed.data.reply.trim()) {
      // An empty reply is fine when a tool already decided what happens next (code's own text is
      // the message: a handover, a consent line, a booking summary), or in an emergency, where
      // code's own 112 line is the message (D-120).
      if (
        !parsed.data.emergency &&
        !session?.effects.handoff &&
        !session?.effects.identityNeeded &&
        !session?.effects.leadConsent &&
        !session?.effects.bookings?.length
      ) {
        return failed(new LlmError('invalid_output', 'the reply was empty'), call);
      }
    }
    outcome.decision = parsed.data;
    outcome.calls.push(call);
    return toolResults;
  }
}
