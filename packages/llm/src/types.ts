/**
 * The LLM behind an interface (D-011): OpenAI by default, any OpenAI-compatible API through a
 * different base URL, and a mock for tests and keyless local runs.
 */

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * A tool the model may ask to run (function calling, Phase 5). The model only ever proposes a
 * call; the caller validates the arguments and decides whether and how to run it (D-015).
 */
export interface ToolDefinition {
  /** `snake_case`, unique within a request. */
  name: string;
  /** What the tool does and when to use it, for the model. */
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

/** A call the model asked for. `arguments` is the model's raw JSON text: never trust it. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** The model's own turn that asked for tools, sent back with their results next time. */
export interface ToolCallsTurn {
  role: 'assistant';
  content: string;
  toolCalls: ToolCall[];
}

/** One tool's result for the model, as text (JSON). */
export interface ToolResultTurn {
  role: 'tool';
  toolCallId: string;
  content: string;
}

export type LlmMessage = ChatTurn | ToolCallsTurn | ToolResultTurn;

/** A JSON schema the reply must follow (structured outputs, strict mode). */
export interface OutputSchema {
  name: string;
  schema: Record<string, unknown>;
  /** What the answer is, for providers that take it as a tool (D-118). */
  description?: string;
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high';

export interface LlmRequest {
  model: string;
  /** Platform rules and the business profile. Earlier sections win (ARCHITECTURE §6). */
  system: string;
  messages: LlmMessage[];
  output: OutputSchema;
  /** Includes a reasoning model's hidden reasoning tokens, so leave room for them. */
  maxOutputTokens: number;
  /** Only for reasoning models; others reject the parameter, so leave it unset for them. */
  reasoningEffort?: ReasoningEffort;
  timeoutMs: number;
  /** Tools the model may call instead of answering. Without them it always answers. */
  tools?: ToolDefinition[];
  /** `none` keeps the tools visible but makes the model answer now (the last tool round). */
  toolChoice?: 'auto' | 'none';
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
  /** Set when the model asked to run tools instead of answering; `json` is then undefined. */
  toolCalls?: ToolCall[];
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
