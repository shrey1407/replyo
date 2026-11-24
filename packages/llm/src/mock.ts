import { LlmError, type LlmErrorKind } from './errors.js';
import type { LlmProvider, LlmRequest, LlmResult } from './types.js';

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
