/**
 * The LLM behind an interface (D-011): OpenAI by default, any OpenAI-compatible API through a
 * different base URL, and a mock for tests and keyless local runs.
 */

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** A JSON schema the reply must follow (structured outputs, strict mode). */
export interface OutputSchema {
  name: string;
  schema: Record<string, unknown>;
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high';

export interface LlmRequest {
  model: string;
  /** Platform rules and the business profile. Earlier sections win (ARCHITECTURE §6). */
  system: string;
  messages: ChatTurn[];
  output: OutputSchema;
  /** Includes a reasoning model's hidden reasoning tokens, so leave room for them. */
  maxOutputTokens: number;
  /** Only for reasoning models; others reject the parameter, so leave it unset for them. */
  reasoningEffort?: ReasoningEffort;
  timeoutMs: number;
}

export interface LlmUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface LlmResult {
  /** The parsed JSON object; the caller validates it against its own schema. */
  json: unknown;
  usage: LlmUsage;
  /** The model that actually answered (may be a dated snapshot of the one requested). */
  model: string;
  latencyMs: number;
}

export interface EmbedRequest {
  model: string;
  /** Texts to embed, in order; the result keeps the same order. */
  input: string[];
  /** The vector size (D-014: 1536). */
  dimensions: number;
  timeoutMs: number;
}

export interface EmbedResult {
  vectors: number[][];
  usage: { inputTokens: number };
  model: string;
  latencyMs: number;
}

export interface LlmProvider {
  readonly name: string;
  complete(request: LlmRequest): Promise<LlmResult>;
  /** Meaning vectors (embeddings) for search (D-014). */
  embed(request: EmbedRequest): Promise<EmbedResult>;
  /**
   * The name stored with this provider's vectors for `model`. Vectors under different names
   * can't be compared, so search and re-embedding go by it (D-014).
   */
  embeddingModelId(model: string): string;
}

export const NO_USAGE: LlmUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};
