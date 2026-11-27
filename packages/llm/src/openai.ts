import { z } from 'zod';
import { LlmError, type LlmErrorKind } from './errors.js';
import type {
  EmbedRequest,
  EmbedResult,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmResult,
} from './types.js';

/**
 * A small client for OpenAI's Chat Completions API with structured outputs. Plain fetch, no
 * SDK: one endpoint, typed, easy to test (like our Telegram client, D-035). Chat Completions
 * rather than the newer Responses API, because other providers speak it too (D-011) — e.g.
 * DeepSeek, through LLM_BASE_URL.
 *
 * Checked against OpenAI's docs on 24 Nov 2026: reasoning models (the GPT-5 family) reject
 * `temperature` and count hidden reasoning tokens inside `max_completion_tokens`.
 */

/**
 * The answer, as a tool (D-118). While the model may call tools, a JSON-only reply format makes
 * some models (Claude through OpenRouter, checked 28 Nov 2026) write "Let me look that up" as
 * their JSON answer and stop, never calling the tool. So while tools may be called the format
 * is dropped and the answer becomes one more tool the model must choose: a real tool, or this
 * one with the answer as its arguments (the same schema the format would have enforced).
 */
export const ANSWER_TOOL = 'final_answer';

export interface OpenAiOptions {
  apiKey: string;
  /** Default https://api.openai.com/v1. */
  baseUrl?: string;
}

const Usage = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative() }).nullish(),
  completion_tokens_details: z
    .object({ reasoning_tokens: z.number().int().nonnegative() })
    .nullish(),
});

const ChatCompletion = z.object({
  model: z.string(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({
          content: z.string().nullish(),
          refusal: z.string().nullish(),
          tool_calls: z
            .array(
              z.object({
                id: z.string().min(1).max(200),
                function: z.object({ name: z.string().max(100), arguments: z.string() }),
              }),
            )
            .nullish(),
        }),
      }),
    )
    .min(1),
  usage: Usage.nullish(),
});

/** Our messages in Chat Completions' shape: tool calls and their results included. */
function toWire(message: LlmMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
  if ('toolCalls' in message) {
    return {
      role: 'assistant',
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  return { role: message.role, content: message.content };
}

const ErrorBody = z.object({
  error: z.object({ code: z.string().nullish(), type: z.string().nullish() }).nullish(),
});

/** Seconds or milliseconds, whichever header the server sent. */
function retryAfterMs(headers: Headers): number | undefined {
  const ms = Number(headers.get('retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return ms;
  const seconds = Number(headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

async function errorFor(res: Response): Promise<LlmError> {
  const body = ErrorBody.safeParse(await res.json().catch(() => ({})));
  const code = body.success ? (body.data.error?.code ?? body.data.error?.type ?? '') : '';
  const label = `LLM provider answered HTTP ${res.status}${code ? ` (${code})` : ''}`;
  if (res.status === 401 || res.status === 403) return new LlmError('auth', label, res.status);
  if (res.status === 429) {
    // "insufficient_quota" also arrives as 429, but waiting won't fix an empty account.
    if (code === 'insufficient_quota') return new LlmError('quota', label, res.status);
    return new LlmError('rate_limited', label, res.status, retryAfterMs(res.headers));
  }
  if (res.status >= 500)
    return new LlmError('server', label, res.status, retryAfterMs(res.headers));
  return new LlmError('bad_request', label, res.status);
}

const Embeddings = z.object({
  model: z.string(),
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative() }).nullish(),
});

export function createOpenAiProvider(options: OpenAiOptions): LlmProvider {
  const base = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const endpoint = `${base}/chat/completions`;

  /** POST with the key; network failures and timeouts become LlmErrors. */
  async function post(url: string, body: unknown, timeoutMs: number): Promise<Response> {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw await errorFor(res);
      return res;
    } catch (err) {
      if (err instanceof LlmError) throw err;
      const name = (err as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new LlmError('timeout', `LLM call timed out after ${timeoutMs} ms`);
      }
      throw new LlmError('network', 'could not reach the LLM provider');
    }
  }

  return {
    name: 'openai',
    embeddingModelId: (model: string) => model,

    async embed(request: EmbedRequest): Promise<EmbedResult> {
      const started = Date.now();
      const res = await post(
        `${base}/embeddings`,
        {
          model: request.model,
          input: request.input,
          dimensions: request.dimensions,
          encoding_format: 'float',
        },
        request.timeoutMs,
      );
      const parsed = Embeddings.safeParse(await res.json().catch(() => undefined));
      if (!parsed.success || parsed.data.data.length !== request.input.length) {
        throw new LlmError('invalid_output', 'unexpected embeddings response');
      }
      const vectors = [...parsed.data.data]
        .sort((a, b) => a.index - b.index)
        .map((d) => d.embedding);
      if (vectors.some((v) => v.length !== request.dimensions)) {
        throw new LlmError('invalid_output', 'embeddings have the wrong size');
      }
      return {
        vectors,
        model: parsed.data.model,
        latencyMs: Date.now() - started,
        usage: { inputTokens: parsed.data.usage?.prompt_tokens ?? 0 },
      };
    },

    async complete(request: LlmRequest): Promise<LlmResult> {
      const started = Date.now();
      const tools = request.tools?.length ? request.tools : undefined;
      const answerAsTool = tools !== undefined && request.toolChoice !== 'none';
      const body = {
        model: request.model,
        messages: [{ role: 'system', content: request.system }, ...request.messages.map(toWire)],
        ...(answerAsTool
          ? {}
          : {
              response_format: {
                type: 'json_schema',
                json_schema: {
                  name: request.output.name,
                  strict: true,
                  schema: request.output.schema,
                },
              },
            }),
        max_completion_tokens: request.maxOutputTokens,
        ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
        // Not strict: zod checks every call anyway, and an invalid one goes back to the model
        // once (ARCHITECTURE §6, "Tools"). Strict tool schemas would also rule out optional
        // arguments and parallel calls.
        ...(tools
          ? {
              tools: [
                ...tools.map((tool) => ({
                  type: 'function',
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  },
                })),
                ...(answerAsTool
                  ? [
                      {
                        type: 'function',
                        function: {
                          name: ANSWER_TOOL,
                          description:
                            request.output.description ??
                            'Give your answer. Call this, instead of writing text, once no other tool is needed.',
                          parameters: request.output.schema,
                          strict: true,
                        },
                      },
                    ]
                  : []),
              ],
              tool_choice: answerAsTool ? 'required' : 'none',
            }
          : {}),
      };

      const res = await post(endpoint, body, request.timeoutMs);

      const parsed = ChatCompletion.safeParse(await res.json().catch(() => undefined));
      if (!parsed.success) throw new LlmError('invalid_output', 'unexpected response shape');
      const usage = parsed.data.usage;
      const result = {
        model: parsed.data.model,
        latencyMs: Date.now() - started,
        usage: {
          inputTokens: usage?.prompt_tokens ?? 0,
          cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
          outputTokens: usage?.completion_tokens ?? 0,
          reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0,
        },
      };
      // An answer we can't use was billed all the same: the error says what it cost.
      const unusable = (kind: LlmErrorKind, message: string) =>
        Object.assign(new LlmError(kind, message), { usage: result.usage, model: result.model });
      const choice = parsed.data.choices[0]!;
      if (choice.message.refusal) throw unusable('refused', 'the model refused to answer');
      if (choice.finish_reason === 'length') {
        throw unusable('invalid_output', 'the reply was cut off (max tokens)');
      }
      const calls = choice.message.tool_calls ?? [];
      const isAnswer = (name: string) => answerAsTool && name === ANSWER_TOOL;
      // Real tools first: an answer given alongside them is premature, and is asked for again.
      const wanted = calls.filter((call) => !isAnswer(call.function.name));
      if (wanted.length > 0) {
        return {
          ...result,
          json: undefined,
          toolCalls: wanted.map((call) => ({
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          })),
        };
      }
      const answer = calls.find((call) => isAnswer(call.function.name));
      if (answer) {
        try {
          return { ...result, json: JSON.parse(answer.function.arguments) as unknown };
        } catch {
          throw unusable('invalid_output', 'the answer was not valid JSON');
        }
      }
      let json: unknown;
      try {
        json = JSON.parse(choice.message.content ?? '');
      } catch {
        throw unusable('invalid_output', 'the reply was not valid JSON');
      }
      return { ...result, json };
    },
  };
}
