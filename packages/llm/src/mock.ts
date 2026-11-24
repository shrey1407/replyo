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
const DEVANAGARI = /[ऀ-ॿ]/;

/**
 * Answers the support-reply schema core uses (`reply`, `no_reply`, `needs_human`): skips
 * "ok" and "thanks", hands "talk to a person" over, and otherwise echoes the question.
 */
export function defaultMockReply(request: LlmRequest): Record<string, unknown> {
  const last = request.messages.at(-1)?.content.trim() ?? '';
  const lastLine = last.split('\n').at(-1)?.trim() ?? '';
  if (SKIP_WORDS.test(lastLine)) return { reply: '', no_reply: true, needs_human: false };
  if (HUMAN_WORDS.test(last)) return { reply: '', no_reply: false, needs_human: true };
  const quoted = last.length > 120 ? `${last.slice(0, 117)}…` : last;
  const reply = DEVANAGARI.test(last)
    ? `(mock AI) आपका संदेश मिला: "${quoted}". असली जवाब LLM key सेट होने पर आएँगे।`
    : `(mock AI) Got it: "${quoted}". Real answers arrive once an LLM key is set.`;
  return { reply, no_reply: false, needs_human: false };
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
  const words = (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));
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
      model: `mock/${request.model}`,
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
