import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BUDGET_FALLBACK_PRICE,
  costMicroUsd,
  createOpenAiProvider,
  isPriced,
  defaultMockReply,
  mockEmbedding,
  LlmError,
  MockLlmProvider,
  withCircuitBreaker,
  type LlmProvider,
  type LlmRequest,
} from '../src/index.js';

// Built at runtime so secret scanners never see a key-shaped literal in the repo.
const apiKey = ['sk', 'test', 'k'.repeat(24)].join('-');

const request = (overrides: Partial<LlmRequest> = {}): LlmRequest => ({
  model: 'gpt-5-mini',
  system: 'You are the assistant for Demo Store.',
  messages: [{ role: 'user', content: 'mera order kab aayega?' }],
  output: {
    name: 'reply',
    schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  maxOutputTokens: 800,
  timeoutMs: 2_000,
  ...overrides,
});

type Handler = (req: IncomingMessage, body: unknown, res: ServerResponse) => void;
let server: Server;
let baseUrl: string;
let handler: Handler;
let received: { headers: IncomingMessage['headers']; body: unknown }[];

const json = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const completion = (content: unknown, extra: Record<string, unknown> = {}) => ({
  model: 'gpt-5-mini-2025-08-07',
  choices: [
    {
      finish_reason: 'stop',
      message: { content: typeof content === 'string' ? content : JSON.stringify(content) },
    },
  ],
  usage: {
    prompt_tokens: 1200,
    completion_tokens: 300,
    prompt_tokens_details: { cached_tokens: 1000 },
    completion_tokens_details: { reasoning_tokens: 128 },
  },
  ...extra,
});

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const body: unknown = raw ? JSON.parse(raw) : undefined;
      received.push({ headers: req.headers, body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  received = [];
  handler = (_req, _body, res) => json(res, 200, completion({ reply: 'hi' }));
});

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (err: unknown) => err as LlmError,
  );

describe('OpenAI provider', () => {
  const provider = () => createOpenAiProvider({ apiKey, baseUrl });

  it('sends a strict structured-output request, with the system rules first', async () => {
    const result = await provider().complete(request({ reasoningEffort: 'low' }));
    const { headers, body } = received[0]!;
    expect(headers.authorization).toBe(`Bearer ${apiKey}`);
    expect(body).toMatchObject({
      model: 'gpt-5-mini',
      messages: [
        { role: 'system', content: 'You are the assistant for Demo Store.' },
        { role: 'user', content: 'mera order kab aayega?' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'reply', strict: true } },
      max_completion_tokens: 800,
      reasoning_effort: 'low',
    });
    expect(body).not.toHaveProperty('temperature'); // reasoning models reject it
    expect(result).toMatchObject({
      json: { reply: 'hi' },
      model: 'gpt-5-mini-2025-08-07',
      usage: {
        inputTokens: 1200,
        cachedInputTokens: 1000,
        outputTokens: 300,
        reasoningTokens: 128,
      },
    });
  });

  it('leaves reasoning_effort out unless asked, for models that reject it', async () => {
    await provider().complete(request());
    expect(received[0]!.body).not.toHaveProperty('reasoning_effort');
  });

  it.each([
    [401, {}, 'auth'],
    [403, {}, 'auth'],
    [429, { error: { code: 'insufficient_quota' } }, 'quota'],
    [429, { error: { code: 'rate_limit_exceeded' } }, 'rate_limited'],
    [500, {}, 'server'],
    [503, {}, 'server'],
    [400, { error: { code: 'invalid_value' } }, 'bad_request'],
    [404, { error: { code: 'model_not_found' } }, 'bad_request'],
  ] as const)('classifies HTTP %i as %s', async (status, body, kind) => {
    handler = (_req, _body, res) => json(res, status, body, { 'retry-after': '7' });
    const err = await failureOf(provider().complete(request()));
    expect(err).toBeInstanceOf(LlmError);
    expect(err?.kind).toBe(kind);
    if (kind === 'rate_limited') expect(err?.retryAfterMs).toBe(7_000);
  });

  it('only outages are retryable', async () => {
    handler = (_req, _body, res) => json(res, 503, {});
    expect((await failureOf(provider().complete(request())))?.retryable).toBe(true);
    handler = (_req, _body, res) => json(res, 400, {});
    expect((await failureOf(provider().complete(request())))?.retryable).toBe(false);
  });

  it('reports refusals, cut-off replies and non-JSON replies as such', async () => {
    handler = (_req, _body, res) =>
      json(res, 200, {
        ...completion(''),
        choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }],
      });
    expect((await failureOf(provider().complete(request())))?.kind).toBe('refused');

    handler = (_req, _body, res) =>
      json(res, 200, {
        ...completion('{"reply": "hal'),
        choices: [{ finish_reason: 'length', message: { content: '{"reply": "hal' } }],
      });
    expect((await failureOf(provider().complete(request())))?.kind).toBe('invalid_output');

    handler = (_req, _body, res) => json(res, 200, completion('not json at all'));
    expect((await failureOf(provider().complete(request())))?.kind).toBe('invalid_output');
  });

  it('says what an unusable answer cost: its tokens were billed all the same', async () => {
    handler = (_req, _body, res) =>
      json(res, 200, {
        ...completion('{"reply": "hal'),
        choices: [{ finish_reason: 'length', message: { content: '{"reply": "hal' } }],
      });
    const cutOff = await failureOf(provider().complete(request()));
    expect(cutOff).toMatchObject({
      kind: 'invalid_output',
      model: 'gpt-5-mini-2025-08-07',
      usage: {
        inputTokens: 1200,
        cachedInputTokens: 1000,
        outputTokens: 300,
        reasoningTokens: 128,
      },
    });
    // No answer at all: nothing to say it cost.
    handler = (_req, _body, res) => json(res, 503, {});
    expect((await failureOf(provider().complete(request())))?.usage).toBeUndefined();
  });

  it('times out, and reports unreachable providers as network errors', async () => {
    handler = () => undefined; // never answers
    const slow = await failureOf(provider().complete(request({ timeoutMs: 200 })));
    expect(slow?.kind).toBe('timeout');

    const nowhere = createOpenAiProvider({ apiKey, baseUrl: 'http://127.0.0.1:1/v1' });
    expect((await failureOf(nowhere.complete(request())))?.kind).toBe('network');
  });

  it('never puts the API key in an error', async () => {
    handler = (_req, _body, res) =>
      json(res, 401, { error: { message: `Incorrect API key provided: ${apiKey}` } });
    const err = await failureOf(provider().complete(request()));
    expect(`${err?.message} ${String(err)} ${JSON.stringify(err)}`).not.toContain(apiKey);
  });
});

describe('mock provider', () => {
  const ask = (text: string) =>
    defaultMockReply(request({ messages: [{ role: 'user', content: text }] }));

  it('skips "ok" and "thanks", hands over requests for a person, and echoes the rest', () => {
    expect(ask('ok 👍')).toMatchObject({ no_reply: true });
    expect(ask('thanks!')).toMatchObject({ no_reply: true });
    expect(ask('can I talk to a real person?')).toMatchObject({ needs_human: true });
    expect(ask('price of the blue kurta?')).toMatchObject({
      no_reply: false,
      needs_human: false,
      reply: expect.stringContaining('(mock AI)') as unknown,
    });
    expect(String(ask('मेरा ऑर्डर कहाँ है?').reply)).toMatch(/^\(mock AI\) आपका संदेश मिला/);
  });

  it('records requests and fails on demand', async () => {
    const mock = new MockLlmProvider();
    mock.failNext('server');
    expect((await failureOf(mock.complete(request())))?.kind).toBe('server');
    await expect(mock.complete(request())).resolves.toMatchObject({ model: 'mock/gpt-5-mini' });
    expect(mock.requests).toHaveLength(2);
  });
});

describe('costs', () => {
  it('prices a model and its dated snapshots alike, in millionths of a dollar', () => {
    const usage = {
      inputTokens: 1200,
      cachedInputTokens: 1000,
      outputTokens: 300,
      reasoningTokens: 128,
    };
    // 200 × 0.25 + 1000 × 0.025 + 300 × 2.00 = 50 + 25 + 600
    expect(costMicroUsd('gpt-5-mini', usage)).toBe(675);
    expect(costMicroUsd('gpt-5-mini-2025-08-07', usage)).toBe(675);
    // OpenRouter's name for the same model, at the same price.
    expect(costMicroUsd('openai/gpt-5-mini', usage)).toBe(675);
    expect(isPriced('anthropic/claude-haiku-5.5')).toBe(true);
    expect(costMicroUsd('some-unknown-model', usage)).toBeUndefined();
  });

  it('knows which models it can price; budgets count the rest above every price it has', () => {
    expect(isPriced('gpt-5-nano-2025-08-07')).toBe(true);
    expect(isPriced('mock/gpt-5-mini')).toBe(true);
    expect(isPriced('some-unknown-model')).toBe(false);
    const one = {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    const out = { ...one, inputTokens: 0, outputTokens: 1_000_000 };
    for (const model of ['gpt-5-mini', 'gpt-5-nano', 'gpt-5.4-mini', 'gpt-5.4-nano']) {
      expect(costMicroUsd(model, one)!).toBeLessThan(BUDGET_FALLBACK_PRICE.input * 1_000_000);
      expect(costMicroUsd(model, out)!).toBeLessThan(BUDGET_FALLBACK_PRICE.output * 1_000_000);
    }
  });
});

describe('circuit breaker', () => {
  let clock = 0;
  const down = () => Promise.reject(new LlmError('server', 'down'));
  const outage: LlmProvider = {
    name: 'down',
    complete: down,
    embed: down,
    embeddingModelId: (m) => m,
  };

  it('opens after repeated outages, fails fast, then lets one trial call through', async () => {
    clock = 0;
    let healthy = false;
    let calls = 0;
    const flaky: LlmProvider = {
      name: 'flaky',
      complete: (req) => {
        calls += 1;
        return healthy ? new MockLlmProvider().complete(req) : outage.complete(req);
      },
      embed: (req) => {
        calls += 1;
        return healthy ? new MockLlmProvider().embed(req) : outage.embed(req);
      },
      embeddingModelId: (m) => m,
    };
    const guarded = withCircuitBreaker(flaky, {
      failureThreshold: 3,
      openMs: 30_000,
      now: () => clock,
    });
    for (let i = 0; i < 3; i += 1) await failureOf(guarded.complete(request()));
    expect(calls).toBe(3);

    expect((await failureOf(guarded.complete(request())))?.kind).toBe('circuit_open');
    expect(calls).toBe(3); // failed fast, without calling the provider

    // Embedding calls share the same breaker: the provider is down for both.
    expect(
      (await failureOf(guarded.embed({ model: 'e', input: ['x'], dimensions: 8, timeoutMs: 1000 })))
        ?.kind,
    ).toBe('circuit_open');

    clock += 30_001;
    healthy = true;
    await expect(guarded.complete(request())).resolves.toBeDefined();
    await expect(guarded.complete(request())).resolves.toBeDefined();
    expect(calls).toBe(5);
  });

  it("doesn't count our own bad requests as outages", async () => {
    clock = 0;
    const bad = () => Promise.reject(new LlmError('bad_request', 'bad'));
    const rejecting: LlmProvider = {
      name: 'strict',
      complete: bad,
      embed: bad,
      embeddingModelId: (m) => m,
    };
    const guarded = withCircuitBreaker(rejecting, { failureThreshold: 2, now: () => clock });
    for (let i = 0; i < 5; i += 1) {
      expect((await failureOf(guarded.complete(request())))?.kind).toBe('bad_request');
    }
  });
});

describe('embeddings', () => {
  const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

  it('OpenAI: sends the model, inputs and size, and keeps the order', async () => {
    handler = (_req, body, res) => {
      const { input } = body as { input: string[] };
      json(res, 200, {
        model: 'text-embedding-3-small',
        // Out of order on purpose: results are matched by `index`.
        data: input
          .map((_t, index) => ({ index, embedding: Array<number>(4).fill(index) }))
          .reverse(),
        usage: { prompt_tokens: 7 },
      });
    };
    const result = await createOpenAiProvider({ apiKey, baseUrl }).embed({
      model: 'text-embedding-3-small',
      input: ['a', 'b', 'c'],
      dimensions: 4,
      timeoutMs: 2_000,
    });
    expect(received[0]!.body).toEqual({
      model: 'text-embedding-3-small',
      input: ['a', 'b', 'c'],
      dimensions: 4,
      encoding_format: 'float',
    });
    expect(result.vectors.map((v) => v[0])).toEqual([0, 1, 2]);
    expect(result.usage.inputTokens).toBe(7);
    expect(
      costMicroUsd(result.model, {
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      }),
    ).toBe(20_000);
  });

  it('OpenAI: refuses vectors of the wrong size', async () => {
    handler = (_req, _body, res) =>
      json(res, 200, { model: 'm', data: [{ index: 0, embedding: [1, 2] }] });
    const err = await failureOf(
      createOpenAiProvider({ apiKey, baseUrl }).embed({
        model: 'm',
        input: ['a'],
        dimensions: 4,
        timeoutMs: 2_000,
      }),
    );
    expect(err?.kind).toBe('invalid_output');
  });

  it('mock: deterministic unit vectors, closer when texts share words', () => {
    const a = mockEmbedding('What are your opening hours on Sunday?', 1536);
    const b = mockEmbedding('Opening hours: Monday to Sunday, 9 am to 7 pm', 1536);
    const c = mockEmbedding('We deliver kurtas across India', 1536);
    expect(mockEmbedding('What are your opening hours on Sunday?', 1536)).toEqual(a);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c));
    expect(mockEmbedding('', 8)).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('tool calling (Phase 5)', () => {
  const provider = () => createOpenAiProvider({ apiKey, baseUrl });
  const hoursTool = {
    name: 'get_store_hours',
    description: 'Opening hours.',
    parameters: { type: 'object', properties: { date: { type: 'string' } } },
  };

  it('OpenAI: offers the tools, and returns the calls the model asked for', async () => {
    handler = (_req, _body, res) =>
      json(res, 200, {
        ...completion(''),
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'get_store_hours', arguments: '{"date":"2026-11-29"}' },
                },
              ],
            },
          },
        ],
      });
    const result = await provider().complete(request({ tools: [hoursTool] }));
    // The answer is a tool too (D-118): the model must pick one, and there is no reply format.
    expect(received[0]!.body).toMatchObject({
      tools: [
        { type: 'function', function: hoursTool },
        {
          type: 'function',
          function: { name: 'final_answer', parameters: request().output.schema, strict: true },
        },
      ],
      tool_choice: 'required',
    });
    expect(received[0]!.body).not.toHaveProperty('response_format');
    expect(result.json).toBeUndefined();
    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'get_store_hours', arguments: '{"date":"2026-11-29"}' },
    ]);
    expect(result.usage.inputTokens).toBe(1200);
  });

  it('OpenAI: sends earlier calls and their results back in its own format', async () => {
    await provider().complete(
      request({
        tools: [hoursTool],
        toolChoice: 'none',
        messages: [
          { role: 'user', content: 'open on Sunday?' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_1', name: 'get_store_hours', arguments: '{}' }],
          },
          { role: 'tool', toolCallId: 'call_1', content: '{"open_now":false}' },
        ],
      }),
    );
    // Tools are listed but can't be called: the reply format is back, and no answer tool.
    expect(received[0]!.body).toHaveProperty('response_format.type', 'json_schema');
    expect((received[0]!.body as { tools: unknown[] }).tools).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({
      tool_choice: 'none',
      messages: [
        { role: 'system' },
        { role: 'user', content: 'open on Sunday?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'get_store_hours', arguments: '{}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"open_now":false}' },
      ],
    });
  });

  it('OpenAI: takes the answer from the answer tool, and real tools before an early answer', async () => {
    const toolCall = (name: string, args: string) => ({
      id: `call_${name}`,
      type: 'function',
      function: { name, arguments: args },
    });
    const replyWith =
      (calls: unknown[]) => (_req: IncomingMessage, _body: unknown, res: ServerResponse) =>
        json(res, 200, {
          ...completion(''),
          choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: calls } }],
        });

    handler = replyWith([toolCall('final_answer', '{"reply":"We open at 9."}')]);
    const described = { ...request().output, description: 'Send your reply; never guess.' };
    const answered = await provider().complete(request({ tools: [hoursTool], output: described }));
    // The caller says what the answer is (the bots add their honesty rule): it travels with it.
    expect(received.at(-1)!.body).toMatchObject({
      tools: [
        {},
        { function: { name: 'final_answer', description: 'Send your reply; never guess.' } },
      ],
    });
    expect(answered.json).toEqual({ reply: 'We open at 9.' });
    expect(answered.toolCalls).toBeUndefined();

    handler = replyWith([
      toolCall('final_answer', '{"reply":"Probably 9."}'),
      toolCall('get_store_hours', '{}'),
    ]);
    const looked = await provider().complete(request({ tools: [hoursTool] }));
    expect(looked.json).toBeUndefined();
    expect(looked.toolCalls?.map((c) => c.name)).toEqual(['get_store_hours']);

    handler = replyWith([toolCall('final_answer', '{"reply":')]);
    const broken = await failureOf(provider().complete(request({ tools: [hoursTool] })));
    expect(broken?.kind).toBe('invalid_output');
  });

  it('OpenAI: sends no tools when there are none', async () => {
    await provider().complete(request({ tools: [] }));
    expect(received[0]!.body).not.toHaveProperty('tools');
    expect(received[0]!.body).not.toHaveProperty('tool_choice');
  });

  it('mock: calls a tool that helps, then reports what it returned', async () => {
    const mock = new MockLlmProvider();
    const asked = await mock.complete(
      request({
        tools: [hoursTool],
        messages: [{ role: 'user', content: 'are you open on sunday?' }],
      }),
    );
    expect(asked.toolCalls).toEqual([
      { id: expect.stringMatching(/^call_/) as unknown, name: 'get_store_hours', arguments: '{}' },
    ]);
    const answered = await mock.complete(
      request({
        tools: [hoursTool],
        messages: [
          { role: 'user', content: 'are you open on sunday?' },
          { role: 'assistant', content: '', toolCalls: asked.toolCalls! },
          { role: 'tool', toolCallId: asked.toolCalls![0]!.id, content: '{"Sunday":"closed"}' },
        ],
      }),
    );
    expect(answered.json).toMatchObject({ reply: '(mock AI) Sunday: closed', needs_human: false });
  });

  it('mock: only ever calls tools it was offered, and none when told not to', () => {
    const ask = (text: string, overrides: Partial<LlmRequest> = {}) =>
      defaultMockReply(request({ messages: [{ role: 'user', content: text }], ...overrides }));
    expect(ask('are you open today?')).not.toHaveProperty('toolCalls');
    expect(
      ask('are you open today?', { tools: [hoursTool], toolChoice: 'none' }),
    ).not.toHaveProperty('toolCalls');
    const orderTools = ['get_order_status', 'list_my_recent_orders'].map((name) => ({
      ...hoursTool,
      name,
    }));
    expect(ask('where is my order #1042?', { tools: orderTools })).toEqual({
      toolCalls: [{ name: 'get_order_status', arguments: { order_number: '1042' } }],
    });
    expect(ask('mera order kab aayega?', { tools: orderTools })).toEqual({
      toolCalls: [{ name: 'list_my_recent_orders', arguments: {} }],
    });
  });

  it('mock: a responder can script calls, raw arguments included', async () => {
    const mock = new MockLlmProvider({
      respond: () => ({ toolCalls: [{ name: 'get_store_hours', arguments: '{not json' }] }),
    });
    const result = await mock.complete(request({ tools: [hoursTool] }));
    expect(result.toolCalls?.[0]).toMatchObject({
      name: 'get_store_hours',
      arguments: '{not json',
    });
    // Without tools on offer, a scripted call is just an odd answer.
    expect((await mock.complete(request())).toolCalls).toBeUndefined();
  });
});

describe('the in-app assistant stand-in (D-117)', () => {
  const tool = (name: string) => ({
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
  });
  const assistant = (text: string, overrides: Partial<LlmRequest> = {}) =>
    defaultMockReply(
      request({
        output: {
          name: 'assistant',
          schema: { type: 'object', properties: {}, additionalProperties: false },
        },
        tools: [tool('create_bot'), tool('open_page')],
        messages: [{ role: 'user', content: text }],
        ...overrides,
      }),
    );

  it('makes the bot asked for, opens pages, and says when it is done', () => {
    expect(assistant('Make a Q&A bot called Tea Corner')).toEqual({
      toolCalls: [{ name: 'create_bot', arguments: { name: 'Tea Corner', type: 'qa' } }],
    });
    expect(assistant('create a customer care bot for me')).toEqual({
      toolCalls: [{ name: 'create_bot', arguments: { name: 'My bot', type: 'support' } }],
    });
    expect(assistant('open insights please')).toEqual({
      toolCalls: [{ name: 'open_page', arguments: { page: 'insights' } }],
    });
    expect(
      assistant('', {
        messages: [
          { role: 'user', content: 'make a bot' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'create_bot', arguments: '{}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: '{"ok":true}' },
        ],
      }),
    ).toEqual({ reply: '(mock AI) Done. Anything else?' });
  });

  it('puts the bot on the page live, and hears a no', () => {
    const botId = '0b9a4c56-8a3e-4a55-9b1e-1f0c2a3d4e5f';
    const other = '1c8b5d67-9b4f-4b66-8c2f-2a1d3b4e5f60';
    const system = `They are on the page: /bots/${botId}/publish\n- Other (bot_id ${other}; qa; draft)`;
    expect(assistant('put it live', { system, tools: [tool('set_bot_status')] })).toEqual({
      toolCalls: [{ name: 'set_bot_status', arguments: { bot_id: botId, status: 'live' } }],
    });
    expect(
      assistant('', {
        messages: [
          { role: 'user', content: 'put it live' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'set_bot_status', arguments: '{}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: '{"ok":false,"declined":true}' },
        ],
      }),
    ).toEqual({ reply: '(mock AI) Okay, I left it as it is.' });
  });

  it('only asks for actions it was offered, and none when told not to', () => {
    expect(assistant('make a bot', { tools: [tool('open_page')] })).toHaveProperty('reply');
    expect(assistant('make a bot', { toolChoice: 'none' })).toHaveProperty('reply');
    expect(assistant('what is a gap list?')).toHaveProperty('reply');
  });
});
