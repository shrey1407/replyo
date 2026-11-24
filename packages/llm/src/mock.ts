import { LlmError, type LlmErrorKind } from './errors.js';
import type { EmbedRequest, EmbedResult, LlmProvider, LlmRequest, LlmResult } from './types.js';

/**
 * A stand-in LLM for tests and for running Replyo without an API key. Deterministic, free,
 * and honest about being fake: its replies start with "(mock AI)".
 */

export type MockResponder = (request: LlmRequest) => unknown;

export interface MockLlmOptions {
  respond?: MockResponder;
  latencyMs?: number;
}

const SKIP_WORDS =
  /^(?:(?:ok|okay|k|thanks|thank you|thx|ty|shukriya|dhanyavaad|👍|🙏|👌|😊)[\s.!]*)+$/iu;
const HUMAN_WORDS = /\b(human|person|agent|real person|insaan|aadmi|baat karni)\b/i;
const GREETING = /^(?:hi+|hello|hey|namaste|namaskar|good (?:morning|afternoon|evening))\b/i;
const DEVANAGARI = /[ऀ-ॿ]/;
/** Words too common to say what a question is about. */
const STOP_WORDS = new Set(
  (
    'the a an and or of to in on for at by is are was be do does did can could will would ' +
    'what when where which who how why your you i me my we our it this that there with from ' +
    'have has any about tell please kya hai hain ka ki ke ko se me mein kaise kab kahan aur ' +
    'much many long take get got give need want know like also just some more'
  ).split(' '),
);

/** Lower-case content words, with a plural "s" dropped ("kurtas" → "kurta"). */
const contentWords = (text: string) =>
  (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));

/** The REFERENCE pieces core put in the prompt: `[K1] title` lines, each followed by its text. */
function referenceBlocks(system: string): { label: string; text: string }[] | undefined {
  const start = system.indexOf('\nREFERENCE');
  if (start < 0) return undefined;
  const body = system.slice(start).split('"""')[1] ?? '';
  return body
    .split(/\n(?=\[K\d+\])/)
    .map((block) => block.trim())
    .filter((block) => /^\[K\d+\]/.test(block))
    .map((block) => ({
      label: /^\[(K\d+)\]/.exec(block)![1]!,
      text: block.split('\n').slice(1).join('\n').trim(),
    }));
}

/** The understand step (D-012): no translation, so the search query is the message itself. */
function mockUnderstand(last: string): Record<string, unknown> {
  const lastLine = last.split('\n').at(-1)?.trim() ?? '';
  const words = contentWords(last);
  const intent = SKIP_WORDS.test(lastLine)
    ? 'thanks'
    : HUMAN_WORDS.test(last)
      ? 'human_request'
      : GREETING.test(lastLine) && words.length <= 1
        ? 'greeting'
        : 'question';
  return {
    language: DEVANAGARI.test(last) ? 'hi' : 'en',
    intent,
    wants_human: intent === 'human_request',
    search_query_en: intent === 'question' ? last.replace(/\s+/g, ' ').slice(0, 300) : '',
    topic: words.slice(0, 3).join(' ') || 'other',
  };
}

/**
 * Answers with the one or two REFERENCE sentences that share the most words with the question,
 * so retrieval can be tried for free; says it isn't sure when none share any.
 */
function mockAnswer(last: string, blocks: { label: string; text: string }[]) {
  const wanted = new Set(contentWords(last));
  let best:
    { label: string; sentences: { text: string; score: number }[]; top: number } | undefined;
  for (const block of blocks) {
    const sentences = block.text
      // Sentences end at ".", "!", "?" or "।", but not after "Dr." or "Rs.".
      .split(/(?<!\b(?:Dr|Mr|Mrs|Ms|St|No|Rs|vs|etc))(?<=[.!?।])\s+|\n+/)
      .map((text) => text.replace(/^[#*\-\s]+/, '').trim())
      .filter(Boolean)
      .map((text) => ({ text, score: contentWords(text).filter((w) => wanted.has(w)).length }));
    const top = Math.max(0, ...sentences.map((s) => s.score));
    if (top > (best?.top ?? 0)) best = { label: block.label, sentences, top };
  }
  if (!best) {
    const reply = DEVANAGARI.test(last)
      ? '(mock AI) मुझे इसके बारे में पक्का नहीं पता।'
      : "(mock AI) I'm not sure about that: it isn't in what I've been taught.";
    return { reply, no_reply: false, needs_human: false, not_sure: true, sources: [] };
  }
  const chosen = [...best.sentences]
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);
  const inOrder = best.sentences.filter((s) => chosen.includes(s)).map((s) => s.text);
  return {
    reply: `(mock AI) ${inOrder.join(' ')}`.slice(0, 1_000),
    no_reply: false,
    needs_human: false,
    not_sure: false,
    sources: [best.label],
  };
}

/**
 * Answers the schemas core uses: `understand` (D-012), and the reply (`reply`, `no_reply`,
 * `needs_human`, `not_sure`, `sources`): skips "ok" and "thanks", hands "talk to a person"
 * over, answers from REFERENCE when the prompt has it, and otherwise echoes the question.
 */
export function defaultMockReply(request: LlmRequest): Record<string, unknown> {
  const last = request.messages.at(-1)?.content.trim() ?? '';
  if (request.output.name === 'understand') return mockUnderstand(last);
  const lastLine = last.split('\n').at(-1)?.trim() ?? '';
  const nothing = { not_sure: false, sources: [] };
  if (SKIP_WORDS.test(lastLine))
    return { reply: '', no_reply: true, needs_human: false, ...nothing };
  if (HUMAN_WORDS.test(last)) return { reply: '', no_reply: false, needs_human: true, ...nothing };
  const blocks = referenceBlocks(request.system);
  if (blocks) return mockAnswer(last, blocks);
  const quoted = last.length > 120 ? `${last.slice(0, 117)}…` : last;
  const reply = DEVANAGARI.test(last)
    ? `(mock AI) आपका संदेश मिला: "${quoted}". असली जवाब LLM key सेट होने पर आएँगे।`
    : `(mock AI) Got it: "${quoted}". Real answers arrive once an LLM key is set.`;
  return { reply, no_reply: false, needs_human: false, ...nothing };
}

/** FNV-1a: a small, stable 32-bit hash. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * A free, deterministic stand-in for an embedding model ("feature hashing"): each word, and
 * each pair of neighbouring words, adds ±1 to a few dimensions. Texts that share words point
 * the same way, so search behaves sensibly in tests and keyless demos — by words, not meaning.
 */
export function mockEmbedding(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  // Content words only: "do" and "take" would make every question look alike.
  const words = contentWords(text.normalize('NFKC'));
  const features = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
  for (const feature of features) {
    const hash = fnv1a(feature);
    vector[hash % dimensions]! += (hash & 0x80000000) === 0 ? 1 : -1;
  }
  const norm = Math.hypot(...vector);
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((v) => v / norm);
}

export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock';
  /** Mock vectors only compare with mock vectors: switching to a real model re-embeds. */
  embeddingModelId(model: string): string {
    return `mock/${model}`;
  }
  /** Every request received, for assertions (tests check what reached "the LLM"). */
  readonly requests: LlmRequest[] = [];
  private readonly failures: LlmErrorKind[] = [];

  constructor(private readonly options: MockLlmOptions = {}) {}

  /** The next `times` calls fail with this kind of error. */
  failNext(kind: LlmErrorKind, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push(kind);
  }

  /** Every embedding request, for assertions. */
  readonly embedRequests: EmbedRequest[] = [];

  embed(request: EmbedRequest): Promise<EmbedResult> {
    this.embedRequests.push(request);
    const failure = this.failures.shift();
    if (failure) return Promise.reject(new LlmError(failure, `mock LLM failure: ${failure}`));
    return Promise.resolve({
      vectors: request.input.map((text) => mockEmbedding(text, request.dimensions)),
      model: this.embeddingModelId(request.model),
      latencyMs: 0,
      usage: { inputTokens: request.input.reduce((n, t) => n + Math.ceil(t.length / 4), 0) },
    });
  }

  async complete(request: LlmRequest): Promise<LlmResult> {
    this.requests.push(request);
    const started = Date.now();
    if (this.options.latencyMs) {
      await new Promise((resolve) => setTimeout(resolve, this.options.latencyMs));
    }
    const failure = this.failures.shift();
    if (failure) throw new LlmError(failure, `mock LLM failure: ${failure}`);

    const json = (this.options.respond ?? defaultMockReply)(request);
    const inputChars =
      request.system.length + request.messages.reduce((n, m) => n + m.content.length, 0);
    return {
      json,
      model: `mock/${request.model}`,
      latencyMs: Date.now() - started,
      usage: {
        // Roughly 4 characters per token, so costs and limits behave plausibly in tests.
        inputTokens: Math.ceil(inputChars / 4),
        cachedInputTokens: 0,
        outputTokens: Math.ceil(JSON.stringify(json).length / 4),
        reasoningTokens: 0,
      },
    };
  }
}
