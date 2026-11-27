/**
 * Tools (Phase 5, milestone 1; ARCHITECTURE §6 "Tools", D-015, D-048, D-050): which tools a bot
 * gets, the tool loop and its limits, plugins, handoff_to_human, store hours and tickets —
 * against real Postgres, with the mock LLM and the fake Telegram.
 */
import { MockLlmProvider, type LlmRequest } from '@replyo/llm';
import { definePlugin, defineTool, PLUGIN_API_VERSION, type ToolContext } from '@replyo/plugin-api';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { plugins } from '../../../plugins/index.js';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  BUILT_IN_TOOLS,
  botProfile,
  composeAnswer,
  createToolbox,
  defineCoreTool,
  getBot,
  openTicket,
  PluginError,
  setOpeningHours,
  texts,
  type ToolChat,
  type Toolbox,
} from '../src/index.js';

let h: Harness;
let shop: TestBusiness;
let clinic: TestBusiness;
let personCounter = 830_000_000;
const newPerson = () => ({ userId: (personCounter += 1), languageCode: 'en' });

const ALL_DAY = {
  weekly: Object.fromEntries(
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '24:00']]]),
  ),
};

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Kurta Corner'); // customer care: handoff, tickets, orders
  clinic = await h.business('Calm Clinic', { template: 'qa' });
});
afterAll(async () => {
  await h.close();
});

async function consented(business: TestBusiness, person = newPerson()) {
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId));
  await business.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  return person;
}

const sentTo = (business: TestBusiness, person: { userId: number }) =>
  business.sent().filter((s) => String(s.params.chat_id) === String(person.userId));

/** A customer's chat, as the AI turn would describe it to the tools. */
async function chatOf(business: TestBusiness, person = newPerson()): Promise<ToolChat> {
  await consented(business, person);
  const result = await business.receive(textUpdate('hello', person), { ai: false });
  const conversationId = result.aiTurns[0]!.conversationId;
  const [conversation] = await business.query((tx) =>
    tx.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId)),
  );
  return {
    conversationId,
    contactId: conversation!.contactId,
    channel: 'telegram',
    identity: {},
    language: 'en',
  };
}

async function profileOf(business: TestBusiness) {
  const bot = await business.query((tx) => getBot(tx, business.replyoBotId));
  return botProfile(bot!);
}

/** One answer through composeAnswer, with the given AI and tools. */
async function answer(
  business: TestBusiness,
  text: string,
  options: { llm?: MockLlmProvider; tools?: Toolbox; chat?: ToolChat } = {},
) {
  return composeAnswer(
    { ...h.deps, llm: options.llm ?? h.llm, tools: options.tools ?? h.deps.tools },
    {
      tenantId: business.tenantId,
      botId: business.replyoBotId,
      bot: await profileOf(business),
      channel: 'telegram',
      history: [],
      latest: [{ from: 'customer', kind: 'text', text }],
      hasContent: false,
      ...(options.chat ? { chat: options.chat } : {}),
    },
  );
}

/** Tool results the model has seen since the person's message. */
const toolResults = (request: LlmRequest) =>
  request.messages.flatMap((m) => (m.role === 'tool' ? [m.content] : []));

const reply = (text: string) => ({
  reply: text,
  no_reply: false,
  needs_human: false,
  not_sure: false,
  sources: [],
});

const offered = async (toolbox: Toolbox, business: TestBusiness) => {
  const bot = await profileOf(business);
  const session = await toolbox.open(h.db, {
    tenantId: business.tenantId,
    botId: business.replyoBotId,
    botName: bot.name,
    skills: bot.skills ?? {},
  });
  return session.definitions.map((d) => d.name).sort();
};

describe('which tools a bot gets (D-050)', () => {
  it('follows the skills: customer care gets orders, tickets and handoff; a Q&A bot nothing', async () => {
    const toolbox = createToolbox({ plugins });
    expect(await offered(toolbox, shop)).toEqual([
      'check_delivery_pincode',
      'create_support_ticket',
      'get_order_status',
      'handoff_to_human',
      'list_my_recent_orders',
    ]);
    expect(await offered(toolbox, clinic)).toEqual([]);
  });

  it('offers store hours to any bot once its hours are set up', async () => {
    const toolbox = createToolbox();
    await setOpeningHours(h.db, clinic.tenantId, clinic.replyoBotId, ALL_DAY);
    expect(await offered(toolbox, clinic)).toEqual(['get_store_hours']);
    await setOpeningHours(h.db, clinic.tenantId, clinic.replyoBotId, null);
    expect(await offered(toolbox, clinic)).toEqual([]);
  });

  it('describes each tool to the AI with a JSON schema of its input', async () => {
    const session = await createToolbox().open(h.db, {
      tenantId: shop.tenantId,
      botId: shop.replyoBotId,
      botName: 'Kurta Corner',
      skills: { tickets: true },
    });
    expect(session.definitions).toEqual([
      expect.objectContaining({
        name: 'create_support_ticket',
        parameters: expect.objectContaining({
          type: 'object',
          properties: expect.objectContaining({
            summary: expect.any(Object) as unknown,
          }) as unknown,
        }) as unknown,
      }),
    ]);
  });
});

describe('the tool loop (ARCHITECTURE §6)', () => {
  it('runs a tool and answers from its result', async () => {
    await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, ALL_DAY);
    const llm = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'get_store_hours', arguments: {} }] }
          : reply(`Yes! ${(JSON.parse(toolResults(request)[0]!) as { today: string }).today}`),
    });
    const outcome = await answer(shop, 'are you open now?', { llm });
    expect(outcome.reply).toBe('Yes! open all day');
    expect(outcome.effects?.used).toEqual(['get_store_hours']);
    expect(outcome.calls.map((c) => c.purpose)).toEqual(['reply', 'reply']);
    expect(llm.requests[0]!.system).toContain('get_store_hours');
    await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, null);
  });

  it('stops a model that keeps calling tools after 3 rounds (EC-D11)', async () => {
    const llm = new MockLlmProvider({
      respond: () => ({ toolCalls: [{ name: 'handoff_to_human', arguments: { reason: 'x' } }] }),
    });
    const outcome = await answer(shop, 'help', { llm });
    expect(llm.requests).toHaveLength(4);
    expect(llm.requests.map((r) => r.toolChoice)).toEqual(['auto', 'auto', 'auto', 'none']);
    // Without a chat the handoff can't happen, so the loop really ran out.
    expect(outcome.decision).toBeUndefined();
    expect(outcome.failure?.kind).toBe('invalid_output');
  });

  it('gives an invalid call back to the model once (EC-D10)', async () => {
    let round = 0;
    const llm = new MockLlmProvider({
      respond: (request) => {
        round += 1;
        if (round === 1)
          return { toolCalls: [{ name: 'create_support_ticket', arguments: { summary: 1 } }] };
        if (round === 2)
          return {
            toolCalls: [
              { name: 'create_support_ticket', arguments: { summary: 'Kurta arrived torn' } },
            ],
          };
        return reply(`done: ${toolResults(request).join(' / ')}`);
      },
    });
    const outcome = await answer(shop, 'my kurta is torn', { llm });
    expect(outcome.decision).toBeDefined();
    const seen = toolResults(llm.requests[1]!);
    expect(JSON.parse(seen[0]!)).toMatchObject({ error: 'invalid_arguments' });
    expect(seen[0]).toContain('summary');
  });

  it('falls back after a second invalid call', async () => {
    const llm = new MockLlmProvider({
      respond: () => ({ toolCalls: [{ name: 'no_such_tool', arguments: '{' }] }),
    });
    const outcome = await answer(shop, 'hm', { llm });
    expect(llm.requests).toHaveLength(2);
    expect(outcome.decision).toBeUndefined();
    expect(outcome.failure?.kind).toBe('invalid_output');
  });

  it('stops a slow tool at its time limit, and records how it went — never its input', async () => {
    let started = false;
    const slow = definePlugin({
      apiVersion: PLUGIN_API_VERSION,
      name: 'slowpoke',
      tools: [
        defineTool({
          name: 'slow_lookup',
          description: 'Never answers.',
          input: z.object({ secret_word: z.string() }),
          run: () => {
            started = true;
            return new Promise(() => undefined);
          },
        }),
      ],
    });
    const tools = createToolbox({ plugins: [slow], timeoutMs: 50 });
    const chat = await chatOf(shop);
    const llm = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'slow_lookup', arguments: { secret_word: 'mango' } }] }
          : reply(`sorry: ${toolResults(request)[0]}`),
    });
    const outcome = await answer(shop, 'look it up', { llm, tools, chat });
    expect(started).toBe(true);
    expect(outcome.reply).toContain('unavailable');
    expect(outcome.effects?.failures).toBe(1);
    const calls = await shop.query((tx) =>
      tx
        .select()
        .from(schema.toolCalls)
        .where(eq(schema.toolCalls.conversationId, chat.conversationId)),
    );
    expect(calls).toEqual([
      expect.objectContaining({
        tool: 'slow_lookup',
        outcome: 'timeout',
        contactId: chat.contactId,
      }),
    ]);
    expect(JSON.stringify(calls)).not.toContain('mango');
  });

  it('turns a tool that throws into "unavailable" for the model', async () => {
    const broken = defineCoreTool({
      name: 'broken_tool',
      description: 'Always fails.',
      input: z.object({}),
      run: () => Promise.reject(new Error('database on fire')),
    });
    const tools = createToolbox({ builtIn: [broken] });
    const llm = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'broken_tool', arguments: {} }] }
          : reply(toolResults(request)[0]!),
    });
    const outcome = await answer(shop, 'try it', { llm, tools });
    expect(JSON.parse(outcome.decision!.reply)).toMatchObject({ error: 'unavailable' });
    expect(outcome.reply).not.toContain('fire');
  });

  it('limits calls per customer per hour, across tools of one group (EC-F03)', async () => {
    const lookup = (name: string) =>
      defineCoreTool({
        name,
        description: 'Looks up.',
        input: z.object({}),
        limit: { group: 'lookups', perHour: 2 },
        run: () => Promise.resolve({ found: false }),
      });
    const tools = createToolbox({ builtIn: [lookup('lookup_a'), lookup('lookup_b')] });
    const chat = await chatOf(shop);
    const results: string[] = [];
    for (const name of ['lookup_a', 'lookup_b', 'lookup_a']) {
      const llm = new MockLlmProvider({
        respond: (request) =>
          toolResults(request).length === 0
            ? { toolCalls: [{ name, arguments: {} }] }
            : reply(toolResults(request)[0]!),
      });
      results.push((await answer(shop, 'look', { llm, tools, chat })).decision!.reply);
    }
    expect(results.map((r) => JSON.parse(r) as unknown)).toEqual([
      { found: false },
      { found: false },
      expect.objectContaining({ error: 'rate_limited' }),
    ]);
  });
});

describe('plugins (D-048)', () => {
  it('get only what plugins may see: the account, the bot and the verified customer', async () => {
    let seen: ToolContext | undefined;
    let glanced: ToolContext | undefined;
    const spy = definePlugin({
      apiVersion: PLUGIN_API_VERSION,
      name: 'spy',
      tools: [
        defineTool({
          name: 'peek',
          description: 'Looks at its context.',
          input: z.object({}),
          needsCustomer: true,
          run: (_input, context) => ((seen = context), Promise.resolve({ ok: true })),
        }),
        defineTool({
          name: 'glance',
          description: 'Doesn’t need the customer.',
          input: z.object({}),
          run: (_input, context) => ((glanced = context), Promise.resolve({ ok: true })),
        }),
      ],
    });
    const chat = { ...(await chatOf(shop)), identity: { phoneE164: '+919876543210' } };
    const llm = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? {
              toolCalls: [
                { name: 'peek', arguments: {} },
                { name: 'glance', arguments: {} },
              ],
            }
          : reply('ok'),
    });
    await answer(shop, 'peek', { llm, tools: createToolbox({ plugins: [spy] }), chat });
    expect(Object.keys(seen!).sort()).toEqual([
      'accountId',
      'apiVersion',
      'bot',
      'chat',
      'now',
      'signal',
    ]);
    expect(seen).toMatchObject({
      accountId: shop.tenantId,
      bot: { id: shop.replyoBotId, name: 'Kurta Corner' },
      chat: { channel: 'telegram', customer: { phoneE164: '+919876543210' }, language: 'en' },
    });
    expect(Object.isFrozen(seen)).toBe(true);
    // A tool that didn't ask for the customer gets none of it.
    expect(glanced?.chat?.customer).toEqual({});
  });

  it('stops a call before it starts once the answer step is out of time', async () => {
    let started = false;
    const tool = defineCoreTool({
      name: 'late_lookup',
      description: 'Too late.',
      input: z.object({}),
      run: () => ((started = true), Promise.resolve({})),
    });
    const session = await createToolbox({ builtIn: [tool] }).open(h.db, {
      tenantId: shop.tenantId,
      botId: shop.replyoBotId,
      botName: 'Kurta Corner',
      skills: {},
    });
    const run = await session.run(
      { id: 'c1', name: 'late_lookup', arguments: '{}' },
      Date.now() - 1,
    );
    expect(run.outcome).toBe('timeout');
    expect(started).toBe(false);
  });

  it('refuses a plugin for another interface version, a taken name and a bad input', () => {
    const tool = (name: string, input: z.ZodType = z.object({})) =>
      defineTool({ name, description: 'x', input, run: () => Promise.resolve({}) });
    const plugin = (tools: ReturnType<typeof tool>[], apiVersion = PLUGIN_API_VERSION) =>
      ({ apiVersion, name: 'p', tools }) as Parameters<typeof definePlugin>[0];
    expect(() => createToolbox({ plugins: [plugin([tool('fine')], 2 as 1)] })).toThrow(
      /v2.*supports v1/,
    );
    expect(() => createToolbox({ plugins: [plugin([tool('handoff_to_human')])] })).toThrow(
      PluginError,
    );
    expect(() => createToolbox({ plugins: [plugin([tool('Bad-Name')])] })).toThrow(
      /valid tool name/,
    );
    expect(() => createToolbox({ plugins: [plugin([tool('just_text', z.string())])] })).toThrow(
      /zod object/,
    );
  });

  it('the sample plugin adds a tool without touching the core: delivery to a pin code', async () => {
    expect(BUILT_IN_TOOLS.map((t) => t.name)).not.toContain('check_delivery_pincode');
    h.deps.tools = createToolbox({ plugins });
    try {
      const asha = await consented(shop);
      const result = await shop.receive(textUpdate('do you deliver to 560001?', asha));
      expect(result.ai[0]?.status).toBe('replied');
      const text = sentTo(shop, asha).at(-1)!.text;
      expect(text).toContain('deliverable: true');
      expect(text).toContain('area: Bengaluru');
    } finally {
      h.deps.tools = createToolbox();
    }
  });
});

describe('handoff_to_human (D-017)', () => {
  it('hands the chat over with the fixed text, whatever the model wrote', async () => {
    const asha = await consented(shop);
    const scripted = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'handoff_to_human', arguments: { reason: 'wants a refund' } }] }
          : reply('I will be your human now'),
    });
    const original = h.deps.llm;
    h.deps.llm = scripted;
    try {
      const result = await shop.receive(textUpdate('I need help with a refund', asha));
      expect(result.ai[0]?.status).toBe('handoff');
      const [conversation] = await shop.query((tx) =>
        tx
          .select()
          .from(schema.conversations)
          .where(eq(schema.conversations.id, result.aiTurns[0]!.conversationId)),
      );
      expect(conversation?.mode).toBe('human');
      const text = sentTo(shop, asha).at(-1)!.text;
      expect(text).toBe(texts.handoffText('en', 'Kurta Corner'));
      expect(text).not.toContain('human now');
    } finally {
      h.deps.llm = original;
    }
  });

  it("can't hand over when there's no chat (the command line)", async () => {
    const llm = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'handoff_to_human', arguments: { reason: 'test' } }] }
          : reply(toolResults(request)[0]!),
    });
    const outcome = await answer(shop, 'person please', { llm });
    expect(outcome.decision?.needs_human).toBe(false);
    expect(JSON.parse(outcome.reply)).toMatchObject({ ok: false });
  });
});

describe('store hours (EC-F09)', () => {
  it('answers "are you open?" from the bot’s hours, in a real chat', async () => {
    await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, {
      timezone: 'Asia/Kolkata',
      weekly: { mon: [['10:00', '19:00']] },
      holidays: [],
      special: [],
    });
    try {
      const asha = await consented(shop);
      await shop.receive(textUpdate('what are your timings?', asha));
      const text = sentTo(shop, asha).at(-1)!.text;
      expect(text).toContain('Monday: 10:00–19:00');
      expect(text).toContain('Sunday: closed');
    } finally {
      await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, null);
    }
  });
});

describe('support tickets (EC-F10)', () => {
  it('raises one, and gives the same number when asked again in the chat', async () => {
    const asha = await consented(shop);
    await shop.receive(textUpdate('my kurta arrived damaged, I want a replacement', asha));
    const first = sentTo(shop, asha).at(-1)!.text;
    expect(first).toMatch(/status: created, ticket: T-\d{4}/);
    await shop.receive(textUpdate('please raise a complaint, it is still damaged', asha));
    const again = sentTo(shop, asha).at(-1)!.text;
    expect(again).toContain(`${/T-\d{4}/.exec(first)![0]}`);
    expect(again).toContain('already_open');
  });

  it('counts one AI reply for an answer that took a tool round (the plan, D-111)', async () => {
    const asha = await consented(shop);
    const result = await shop.receive(textUpdate('the kurta arrived damaged, please help', asha));
    expect(result.ai[0]?.status).toBe('replied');
    expect(result.ai[0]?.reason).toBeUndefined();
    expect(sentTo(shop, asha).at(-1)!.text).toMatch(/ticket: T-\d{4}/);
    const runs = await shop.query((tx) =>
      tx
        .select()
        .from(schema.llmRuns)
        .where(eq(schema.llmRuns.conversationId, result.aiTurns[0]!.conversationId)),
    );
    const replies = runs.filter((r) => r.purpose === 'reply');
    // The round that asked for the ticket, then the answer: both cost, one is a reply.
    expect(replies.map((r) => r.outcome).sort()).toEqual(['no_reply', 'replied']);
    expect(replies.every((r) => (r.costMicroUsd ?? 0) > 0)).toBe(true);
  });

  it('numbers tickets per account from T-1001, and allows 3 a day per customer', async () => {
    const other = await h.business('Other Shop');
    const chat = await chatOf(other);
    const open = () =>
      openTicket(h.db, {
        tenantId: other.tenantId,
        botId: other.replyoBotId,
        conversationId: chat.conversationId,
        contactId: chat.contactId,
        summary: 'Parcel lost',
        category: 'delivery',
        priority: 'high',
      });
    const close = () =>
      other.query((tx) =>
        tx
          .update(schema.supportTickets)
          .set({ status: 'closed', closedAt: new Date() })
          .where(eq(schema.supportTickets.conversationId, chat.conversationId)),
      );
    expect(await open()).toEqual({ status: 'created', ticket: 'T-1001' });
    await close();
    expect(await open()).toEqual({ status: 'created', ticket: 'T-1002' });
    await close();
    expect(await open()).toEqual({ status: 'created', ticket: 'T-1003' });
    await close();
    expect(await open()).toEqual({ status: 'limit_reached' });
  });

  it('keeps one open ticket per chat even when two turns race', async () => {
    const other = await h.business('Racing Shop');
    const chat = await chatOf(other);
    const open = () =>
      openTicket(h.db, {
        tenantId: other.tenantId,
        botId: other.replyoBotId,
        conversationId: chat.conversationId,
        contactId: chat.contactId,
        summary: 'Wrong size',
        category: 'product',
        priority: 'normal',
      });
    const results = await Promise.all([open(), open(), open()]);
    expect(new Set(results.map((r) => ('ticket' in r ? r.ticket : r.status)))).toEqual(
      new Set(['T-1001']),
    );
  });
});
