/**
 * Handoff triggers, summaries, owner alerts and lead capture (Phase 5, milestone 3; D-017,
 * D-086 – D-088) — against real Postgres, with the mock LLM and the fake Telegram and WhatsApp.
 */
import { MockLlmProvider, type LlmRequest, type LlmProvider } from '@replyo/llm';
import { definePlugin, defineTool, PLUGIN_API_VERSION } from '@replyo/plugin-api';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createHarness,
  quietLogger,
  schema,
  type Harness,
  type TestBusiness,
} from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import { createDb, createPool } from '../../db/src/index.js';
import {
  botProfile,
  composeAnswer,
  createToolbox,
  getBot,
  leadsCsv,
  listLeads,
  runSkillsHousekeeping,
  sendOutboundMessage,
  setAlertEmail,
  setOpeningHours,
  texts,
  type AlertMailer,
} from '../src/index.js';

let h: Harness;
const pool = createPool(testUrls.app, {
  applicationName: 'test-housekeeping',
  max: 2,
  onError: () => {},
});
let personCounter = 850_000_000;
const newPerson = () => ({ userId: (personCounter += 1), languageCode: 'en' });
type Person = ReturnType<typeof newPerson>;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
  await pool.end();
});

async function consented(business: TestBusiness, person: Person = newPerson()) {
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
const lastTo = (business: TestBusiness, person: Person) =>
  business
    .sent()
    .filter((s) => String(s.params.chat_id) === String(person.userId))
    .at(-1)!;

/** Runs `work` with this AI answering, then puts the harness's back. */
async function withAi<T>(llm: LlmProvider, work: () => Promise<T>): Promise<T> {
  const original = h.deps.llm;
  h.deps.llm = llm;
  try {
    return await work();
  } finally {
    h.deps.llm = original;
  }
}

const reply = (text: string, extra: Record<string, unknown> = {}) => ({
  reply: text,
  no_reply: false,
  needs_human: false,
  not_sure: false,
  sources: [],
  ...extra,
});
const toolResults = (request: LlmRequest) =>
  request.messages.flatMap((m) => (m.role === 'tool' ? [m.content] : []));

async function handoffsOf(business: TestBusiness) {
  return business.query((tx) =>
    tx.select().from(schema.handoffs).orderBy(schema.handoffs.createdAt),
  );
}

const recorder = () => {
  const sent: { to: string; subject: string; text: string }[] = [];
  const mailer: AlertMailer = { send: (message) => (sent.push(message), Promise.resolve()) };
  return { sent, mailer };
};

const housekeeping = (business: TestBusiness, mailer?: AlertMailer, now?: Date) =>
  runSkillsHousekeeping(
    {
      pool,
      db: createDb(pool),
      llm: h.llm,
      ai: h.deps.ai,
      ...(mailer ? { mailer } : {}),
      logger: quietLogger,
    },
    { onlyTenants: [business.tenantId], ...(now ? { now: () => now } : {}) },
  );

describe('handoff triggers (D-086)', () => {
  it('the person asks: /human, with a message that knows the team is away', async () => {
    const shop = await h.business('Kurta Corner');
    // Open only an hour a week, at a time that isn't now.
    const away = new Date(Date.now() + 3 * 86_400_000);
    const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][away.getUTCDay()]!;
    await setOpeningHours(h.db, shop.tenantId, shop.replyoBotId, {
      timezone: 'UTC',
      weekly: { [day]: [['03:00', '04:00']] },
    });
    const asha = await consented(shop);
    await shop.receive(textUpdate('/human', asha));
    expect(lastTo(shop, asha).text).toMatch(
      /^The Kurta Corner team is away right now\. A person will reply here (?:on \w+|today|tomorrow) at 03:00\.$/,
    );
    expect(await handoffsOf(shop)).toEqual([
      expect.objectContaining({ reason: 'asked', endedAt: null }),
    ]);
  });

  it('the AI decides, with handoff_to_human: its reason kept, masked', async () => {
    const shop = await h.business('Kurta Corner 2');
    const asha = await consented(shop);
    const llm = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? {
              toolCalls: [
                { name: 'handoff_to_human', arguments: { reason: 'refund for asha@example.in' } },
              ],
            }
          : reply(''),
    });
    const result = await withAi(llm, () => shop.receive(textUpdate('I need a refund', asha)));
    expect(result.ai[0]).toMatchObject({ status: 'handoff', reason: 'ai' });
    const [handoff] = await handoffsOf(shop);
    expect(handoff?.note).toBeTruthy();
    expect(handoff?.note).not.toContain('asha@example.in');
  });

  it('the AI is unsure twice in a row', async () => {
    const shop = await h.business('Kurta Corner 3');
    const asha = await consented(shop);
    const unsure = new MockLlmProvider({
      respond: () => reply("I'm not sure.", { not_sure: true }),
    });
    const first = await withAi(unsure, () =>
      shop.receive(textUpdate('do you make sherwanis?', asha)),
    );
    expect(first.ai[0]).toMatchObject({ status: 'replied', reason: 'not_sure' });
    const second = await withAi(unsure, () => shop.receive(textUpdate('and lehengas?', asha)));
    expect(second.ai[0]).toMatchObject({ status: 'handoff', reason: 'unsure' });
    expect(lastTo(shop, asha).text).toBe(texts.handoffText('en', 'Kurta Corner 3'));
  });

  it('the same question three times, without another AI call (EC-D18)', async () => {
    const shop = await h.business('Kurta Corner 4');
    const asha = await consented(shop);
    const llm = new MockLlmProvider({ respond: () => reply('Refunds take 5-7 days.') });
    await withAi(llm, async () => {
      await shop.receive(textUpdate('where is my refund?', asha));
      await shop.receive(textUpdate('where is my refund??', asha));
      const calls = llm.requests.length;
      const third = await shop.receive(textUpdate('WHERE IS MY REFUND', asha));
      expect(third.ai[0]).toMatchObject({ status: 'handoff', reason: 'repeated' });
      expect(llm.requests).toHaveLength(calls);
    });
  });

  it('a tool keeps failing', async () => {
    const shop = await h.business('Kurta Corner 5');
    const broken = definePlugin({
      apiVersion: PLUGIN_API_VERSION,
      name: 'broken',
      tools: [
        defineTool({
          name: 'flaky_lookup',
          description: 'Fails.',
          input: z.object({}),
          run: () => Promise.reject(new Error('down')),
        }),
      ],
    });
    const asha = await consented(shop);
    const llm = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length < 2
          ? { toolCalls: [{ name: 'flaky_lookup', arguments: {} }] }
          : reply("Sorry, I can't check right now."),
    });
    const original = h.deps.tools;
    h.deps.tools = createToolbox({ plugins: [broken] });
    try {
      const result = await withAi(llm, () => shop.receive(textUpdate('check it please', asha)));
      expect(result.ai[0]).toMatchObject({ status: 'handoff', reason: 'tool_failing' });
    } finally {
      h.deps.tools = original;
    }
  });

  it('an angry person (the understand step)', async () => {
    const shop = await h.business('Kurta Corner 6');
    const bot = await shop.query((tx) => getBot(tx, shop.replyoBotId));
    const ask = (profile: ReturnType<typeof botProfile>) =>
      composeAnswer(h.deps, {
        tenantId: shop.tenantId,
        botId: shop.replyoBotId,
        bot: profile,
        channel: 'telegram',
        history: [],
        latest: [
          { from: 'customer', kind: 'text', text: 'WORST service ever, you are all FRAUD!!!' },
        ],
        hasContent: true,
      });
    const angry = await ask(botProfile(bot!));
    expect(angry).toMatchObject({ handoffReason: 'angry', decision: { needs_human: true } });
    // No person behind the bot: it answers, calmly.
    const alone = await ask({ ...botProfile(bot!), handoff: false });
    expect(alone.handoffReason).toBeUndefined();
  });

  it('the daily AI budget is used up: a person, not silence', async () => {
    const shop = await h.business('Kurta Corner 7');
    await shop.query((tx) =>
      tx
        .update(schema.bots)
        .set({ dailyBudgetMicroUsd: 0 })
        .where(eq(schema.bots.id, shop.replyoBotId)),
    );
    const asha = await consented(shop);
    const calls = h.llm.requests.length;
    const result = await shop.receive(textUpdate('hello there', asha));
    expect(result.ai[0]).toMatchObject({ status: 'handoff', reason: 'budget' });
    expect(h.llm.requests).toHaveLength(calls);
  });

  it('never happens on a bot without a person behind it', async () => {
    const qa = await h.business('Calm Clinic', { template: 'qa' });
    const asha = await consented(qa);
    const llm = new MockLlmProvider({ respond: () => reply("I'm not sure.", { not_sure: true }) });
    await withAi(llm, async () => {
      for (let i = 0; i < 3; i += 1) {
        const result = await qa.receive(textUpdate('is the doctor in on sunday?', asha));
        expect(result.ai[0]?.status).toBe('replied');
      }
    });
    expect(await handoffsOf(qa)).toEqual([]);
  });
});

describe('after a handoff: the summary and the 15-minute alert (EC-G03)', () => {
  it('writes a summary for the agent, as a conversation cost', async () => {
    const shop = await h.business('Summary Shop');
    const asha = await consented(shop);
    await shop.receive(textUpdate('my kurta is torn, I want a replacement', asha));
    await shop.receive(textUpdate('/human', asha));
    expect(await housekeeping(shop)).toMatchObject({ summarized: 1 });
    const [handoff] = await handoffsOf(shop);
    expect(handoff?.summary).toMatch(/^\(mock AI\) The customer wrote: /);
    const runs = await shop.query((tx) =>
      tx.select().from(schema.llmRuns).where(eq(schema.llmRuns.purpose, 'summary')),
    );
    expect(runs).toEqual([
      expect.objectContaining({ conversationId: handoff!.conversationId, outcome: 'handoff' }),
    ]);
  });

  it('emails the owner when nobody has answered for 15 minutes', async () => {
    const shop = await h.business('Waiting Shop');
    await setAlertEmail(h.db, shop.tenantId, shop.replyoBotId, 'Owner@Example.in');
    const asha = await consented(shop);
    await shop.receive(textUpdate('/human', asha));
    const { sent, mailer } = recorder();
    await housekeeping(shop, mailer);
    expect(sent).toEqual([]); // not 15 minutes yet

    await shop.query((tx) =>
      tx.update(schema.handoffs).set({ createdAt: sql`now() - interval '16 minutes'` }),
    );
    expect(await housekeeping(shop, mailer)).toMatchObject({ alerted: 1 });
    await housekeeping(shop, mailer); // the outbox: sent once, by the next run at the latest
    expect(sent).toEqual([
      expect.objectContaining({
        to: 'owner@example.in',
        subject: 'Someone is waiting for a person: Waiting Shop',
        text: expect.stringContaining(
          'Why the chat was handed over: they asked for a person.',
        ) as unknown,
      }),
    ]);
    await housekeeping(shop, mailer);
    expect(sent).toHaveLength(1);
  });

  it('counts only opening hours, and stays quiet once an agent has replied', async () => {
    const closed = await h.business('Closed Shop');
    await setAlertEmail(h.db, closed.tenantId, closed.replyoBotId, 'owner@example.in');
    // Open one minute a week, an hour from now: nothing of the wait counts yet.
    const soon = new Date(Date.now() + 3_600_000);
    const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][soon.getUTCDay()]!;
    const hh = String(soon.getUTCHours()).padStart(2, '0');
    await setOpeningHours(h.db, closed.tenantId, closed.replyoBotId, {
      timezone: 'UTC',
      weekly: { [day]: [[`${hh}:00`, `${hh}:01`]] },
    });
    const asha = await consented(closed);
    await closed.receive(textUpdate('/human', asha));
    await closed.query((tx) =>
      tx.update(schema.handoffs).set({ createdAt: sql`now() - interval '3 hours'` }),
    );
    expect(await housekeeping(closed, recorder().mailer)).toMatchObject({ alerted: 0 });
    expect(await handoffsOf(closed)).toEqual([expect.objectContaining({ alertedAt: null })]);
    // …until 15 minutes of it have passed.
    const later = new Date(soon.getTime() - (soon.getTime() % 3_600_000) + 16 * 60_000);
    await setOpeningHours(h.db, closed.tenantId, closed.replyoBotId, {
      timezone: 'UTC',
      weekly: { [day]: [[`${hh}:00`, `${hh}:30`]] },
    });
    expect(await housekeeping(closed, recorder().mailer, later)).toMatchObject({ alerted: 1 });

    const answered = await h.business('Answered Shop');
    await setAlertEmail(h.db, answered.tenantId, answered.replyoBotId, 'owner@example.in');
    const ravi = await consented(answered);
    const result = await answered.receive(textUpdate('/human', ravi));
    await answered.query(async (tx) => {
      await tx.update(schema.handoffs).set({ createdAt: sql`now() - interval '20 minutes'` });
      await tx.insert(schema.messages).values({
        tenantId: answered.tenantId,
        conversationId:
          result.aiTurns[0]?.conversationId ??
          (await tx.select().from(schema.conversations))[0]!.id,
        channelId: answered.channelId,
        direction: 'outbound',
        author: 'agent',
        text: 'Hi, I am Priya from the team.',
        status: 'sent',
      });
    });
    expect(await housekeeping(answered, recorder().mailer)).toMatchObject({ alerted: 0 });
    expect(await answered.query((tx) => tx.select().from(schema.notifications))).toEqual([]);
  });

  it('sends an email once, even when two runs overlap', async () => {
    const shop = await h.business('Overlap Shop');
    await setAlertEmail(h.db, shop.tenantId, shop.replyoBotId, 'owner@example.in');
    const asha = await consented(shop);
    await shop.receive(textUpdate('/human', asha));
    await shop.query((tx) =>
      tx.update(schema.handoffs).set({ createdAt: sql`now() - interval '16 minutes'` }),
    );
    // A slow mail server: the first run queues the alert and is still sending when the second
    // starts.
    const sent: string[] = [];
    const slow: AlertMailer = {
      send: (m) =>
        new Promise((resolve) => setTimeout(() => (sent.push(m.subject), resolve()), 200)),
    };
    await housekeeping(shop, recorder().mailer);
    await Promise.all([housekeeping(shop, slow), housekeeping(shop, slow)]);
    expect(sent).toHaveLength(1);
  });

  it('retries a failing mail server, then gives up', async () => {
    const shop = await h.business('Flaky Mail Shop');
    await setAlertEmail(h.db, shop.tenantId, shop.replyoBotId, 'owner@example.in');
    const asha = await consented(shop);
    await shop.receive(textUpdate('/human', asha));
    await shop.query((tx) =>
      tx.update(schema.handoffs).set({ createdAt: sql`now() - interval '16 minutes'` }),
    );
    const broken: AlertMailer = { send: () => Promise.reject(new Error('550 relay denied')) };
    for (let i = 0; i < 6; i += 1) {
      await housekeeping(shop, broken);
      // Skip the backoff between tries.
      await shop.query((tx) => tx.update(schema.notifications).set({ lockedUntil: null }));
    }
    const [notification] = await shop.query((tx) => tx.select().from(schema.notifications));
    expect(notification).toMatchObject({ status: 'failed', attempts: 5 });
    expect(notification?.lastError).not.toContain('relay');
  });
});

describe('lead capture (D-087, T-45)', () => {
  it('asks once with the consent line, then saves the details the person wrote, and emails the owner', async () => {
    const academy = await h.business('Spoken English Academy', { template: 'leads' });
    await setAlertEmail(h.db, academy.tenantId, academy.replyoBotId, 'owner@academy.example');
    const asha = await consented(academy);

    await academy.receive(textUpdate("I'm interested in the spoken English course", asha));
    const asked = lastTo(academy, asha);
    expect(asked.text.endsWith(texts.leadConsentLine('en', 'Spoken English Academy'))).toBe(true);
    expect(asked.params.reply_markup).toEqual({
      keyboard: [[{ text: 'Share my phone number', request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    });
    let [lead] = await academy.query((tx) => tx.select().from(schema.leads));
    expect(lead).toMatchObject({
      status: 'asked',
      name: null,
      phoneE164: null,
      email: null,
      consentVersion: 1,
    });

    await academy.receive(textUpdate('Asha here, 98765 43210', asha));
    [lead] = await academy.query((tx) => tx.select().from(schema.leads));
    expect(lead).toMatchObject({ status: 'saved', phoneE164: '+919876543210' });
    expect(lead?.consentedAt).toBeInstanceOf(Date);

    // Asked only once: interest again doesn't bring the consent line back.
    await academy.receive(textUpdate('I want to join the weekend batch too', asha));
    expect(lastTo(academy, asha).text).not.toContain('Reply “no”');

    const { sent, mailer } = recorder();
    await housekeeping(academy, mailer);
    expect(sent).toEqual([
      expect.objectContaining({
        to: 'owner@academy.example',
        subject: 'New lead for Spoken English Academy: +919876543210',
        text: expect.stringContaining('Phone: +919876543210') as unknown,
      }),
    ]);
    const csv = leadsCsv(await listLeads(h.db, academy.tenantId, academy.replyoBotId));
    expect(csv).toContain(`"'+919876543210"`);
  });

  it('never saves before the consent line, nor without an answer to it', async () => {
    const academy = await h.business('Coaching Centre', { template: 'leads' });
    const ravi = await consented(academy);
    // Details before any consent line: the line comes first, nothing is kept.
    await academy.receive(textUpdate('call me at 98111 11111, I want admission', ravi));
    expect(lastTo(academy, ravi).text).toContain(texts.leadConsentLine('en', 'Coaching Centre'));
    let [lead] = await academy.query((tx) => tx.select().from(schema.leads));
    expect(lead).toMatchObject({ status: 'asked', phoneE164: null });

    // Saving in the same breath as asking: they haven't answered yet.
    const meera = await consented(academy);
    const hasty = new MockLlmProvider({
      respond: (request) => {
        const seen = toolResults(request).length;
        if (seen === 0)
          return {
            toolCalls: [
              { name: 'capture_lead', arguments: { step: 'ask', interest: 'admission' } },
            ],
          };
        if (seen === 1)
          return {
            toolCalls: [{ name: 'capture_lead', arguments: { step: 'save', name: 'Meera' } }],
          };
        return reply(toolResults(request).join(' | '));
      },
    });
    await withAi(hasty, () => academy.receive(textUpdate('admission please, 9822222222', meera)));
    // Both calls were told "asking": nothing was asked yet, so nothing could be saved.
    expect(lastTo(academy, meera).text.match(/asking/g)).toHaveLength(2);
    expect(lastTo(academy, meera).text).toContain(texts.leadConsentLine('en', 'Coaching Centre'));
    const leads = await academy.query((tx) => tx.select().from(schema.leads));
    expect(leads.every((l) => l.status === 'asked' && l.phoneE164 === null)).toBe(true);

    // A no is final.
    const decline = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'capture_lead', arguments: { step: 'declined' } }] }
          : reply('No problem!'),
    });
    await withAi(decline, () => academy.receive(textUpdate('no thanks', ravi)));
    [lead] = await academy.query((tx) =>
      tx.select().from(schema.leads).where(eq(schema.leads.status, 'declined')),
    );
    expect(lead).toBeDefined();
  });

  it('checks the number: an invalid one is asked again, never saved', async () => {
    const academy = await h.business('Music School', { template: 'leads' });
    const kabir = await consented(academy);
    await academy.receive(textUpdate("I'm interested in guitar classes", kabir));
    const save = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'capture_lead', arguments: { step: 'save', name: 'Kabir' } }] }
          : reply(toolResults(request)[0]!),
    });
    await withAi(save, () => academy.receive(textUpdate('my number is 12345', kabir)));
    expect(lastTo(academy, kabir).text).toContain('invalid');
    const [lead] = await academy.query((tx) => tx.select().from(schema.leads));
    expect(lead?.status).toBe('asked');
  });

  it('uses the number WhatsApp verified when the person says yes', async () => {
    const wa = await h.whatsappBusiness('WA Academy', { template: 'leads' });
    await wa.receive({ from: '919833333333', text: 'hello' });
    await wa.receive({ from: '919833333333', text: "I'm interested in the IELTS course" });
    const save = new MockLlmProvider({
      respond: (request) =>
        toolResults(request).length === 0
          ? { toolCalls: [{ name: 'capture_lead', arguments: { step: 'save', name: 'Neha' } }] }
          : reply('Thanks Neha, we will call you.'),
    });
    await withAi(save, () =>
      wa.receive({ from: '919833333333', text: "yes please call me, I'm Neha" }),
    );
    const [lead] = await wa.query((tx) => tx.select().from(schema.leads));
    expect(lead).toMatchObject({ status: 'saved', name: 'Neha', phoneE164: '+919833333333' });

    // A name the person never wrote isn't saved: the AI can't make one up.
    await wa.receive({ from: '919844444444', text: 'hello' });
    await wa.receive({ from: '919844444444', text: "I'm interested in the IELTS course" });
    await withAi(save, () => wa.receive({ from: '919844444444', text: 'yes please call me' }));
    const leads = await wa.query((tx) => tx.select().from(schema.leads));
    expect(leads.find((l) => l.phoneE164 === '+919844444444')).toMatchObject({
      status: 'saved',
      name: null,
    });
  });

  it('goes with the customer when their data is erased', async () => {
    const academy = await h.business('Erasure Academy', { template: 'leads' });
    const asha = await consented(academy);
    await academy.receive(textUpdate("I'm interested in the course", asha));
    await academy.receive(textUpdate('Asha, 9876543210', asha));
    await academy.query((tx) => tx.delete(schema.contacts));
    expect(await academy.query((tx) => tx.select().from(schema.leads))).toEqual([]);
  });

  it('records an ask only with the message that shows the consent line (D-087)', async () => {
    // Asked, but the same turn ends in a handoff: the line never went out, so no ask is kept.
    const shop = await h.business('Care And Leads');
    await shop.query((tx) =>
      tx
        .update(schema.bots)
        .set({ skills: { handoff: true, tickets: true, orders: true, leads: true } })
        .where(eq(schema.bots.id, shop.replyoBotId)),
    );
    const asha = await consented(shop);
    const askThenHandOver = new MockLlmProvider({
      respond: (request) => {
        const seen = toolResults(request).length;
        if (seen === 0)
          return { toolCalls: [{ name: 'capture_lead', arguments: { step: 'ask' } }] };
        if (seen === 1)
          return { toolCalls: [{ name: 'handoff_to_human', arguments: { reason: 'complex' } }] };
        return reply('');
      },
    });
    const result = await withAi(askThenHandOver, () =>
      shop.receive(textUpdate('I want a bulk order quote', asha)),
    );
    expect(result.ai[0]?.status).toBe('handoff');
    expect(await shop.query((tx) => tx.select().from(schema.leads))).toEqual([]);

    // The line is queued but not yet sent: details given meanwhile can't be saved.
    const academy = await h.business('Slow Line Academy', { template: 'leads' });
    const ravi = await consented(academy);
    await academy.receive(textUpdate("I'm interested in your course", ravi), { deliver: false });
    const [ask] = await academy.query((tx) => tx.select().from(schema.leads));
    expect(ask).toMatchObject({ status: 'asked' });
    await academy.receive(textUpdate('Ravi, 98111 11111', ravi), { deliver: false });
    expect((await academy.query((tx) => tx.select().from(schema.leads)))[0]?.status).toBe('asked');
    // Once it's out, the next answer counts.
    await sendOutboundMessage(
      { tenantId: academy.tenantId, messageId: ask!.consentMessageId!, isLastAttempt: false },
      h.deps,
    );
    await academy.receive(textUpdate('yes, Ravi, 98111 11111', ravi));
    expect((await academy.query((tx) => tx.select().from(schema.leads)))[0]).toMatchObject({
      status: 'saved',
      phoneE164: '+919811111111',
    });
  });
});
