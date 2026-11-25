/**
 * Phase 5's skills on the web (PLAN.md Phase 5, "Done when"), through the whole pipeline: a web
 * message is saved, queued, processed by the worker's jobs on real queues, answered by the AI
 * turn with tools (the mock AI), and delivered as a live event; the owner's email goes out from
 * the worker's housekeeping job.
 *
 * - A shop's logged-in customer (its server signed who they are, D-062) gets their order's status
 *   with no phone step; an anonymous visitor is asked to log in; someone else's order is "not
 *   found" (TRACKS contract 1, D-082, D-083).
 * - A lead-capture bot on its link page asks once under the consent line, saves the lead only
 *   after the answer, and the owner gets the email (D-087, D-088).
 */
import { randomBytes } from 'node:crypto';
import { web } from '@replyo/channels';
import {
  DEMO_ORDERS_CSV,
  importOrderCsv,
  listLeads,
  setAlertEmail,
  texts,
  verifiedIdentityOf,
  webChat,
  type AlertMailer,
} from '@replyo/core';
import { createPool, schema, withTenant, type TenantTx } from '@replyo/db';
import {
  defaultMockReply,
  MockLlmProvider,
  type LlmRequest,
  type MockResponder,
} from '@replyo/llm';
import { createLogger } from '@replyo/observability';
import { createQueues, createWorkerConnection, enqueueEvent, type Queues } from '@replyo/queue';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_REDIS_URL, testUrls } from '../../../test/support.js';
import { waitFor } from '../../../test/wait.js';
import { createWebHarness, type WebHarness, type WebTestBot } from '../../../test/web.js';
import { startJobWorkers, type JobWorkers } from '../src/jobs.js';

const SHOP = 'https://shop.example';
/** Replyo's own origin: the link pages chat from here, by the bot's handle. */
const REPLYO = 'https://replyo.example';
/** The example shop's pretend customers (examples/shop/lib/users.ts), as its server signs them. */
const ASHA = {
  id: 'cust-asha',
  name: 'Asha Verma',
  email: 'asha@example.com',
  phone: '+919812345678',
};
const RAVI = {
  id: 'cust-ravi',
  name: 'Ravi Kumar',
  email: 'ravi@example.com',
  phone: '+919876500000',
};
const OWNER = 'owner@academy.example';

const prefix = `replyo-test-${randomBytes(4).toString('hex')}`;
const connection = createWorkerConnection(TEST_REDIS_URL);
const pool = createPool(testUrls.app, {
  applicationName: 'test-web-skills',
  max: 2,
  onError: () => {},
});
let w: WebHarness;
let queues: Queues;
let workers: JobWorkers;
let shop: WebTestBot;
let academy: WebTestBot;

/** The owner emails the worker sent. */
const emails: { to: string; subject: string; text: string }[] = [];
const mailer: AlertMailer = { send: (email) => (emails.push(email), Promise.resolve()) };
/** The mock AI, unless a test says how it answers. */
let respond: MockResponder | undefined;
const llm = new MockLlmProvider({ respond: (request) => (respond ?? defaultMockReply)(request) });

beforeAll(async () => {
  w = await createWebHarness();
  shop = await w.bot({ name: 'Kurta Corner', identity: true, allowedOrigins: [SHOP] });
  academy = await w.bot({ name: 'Spoken English Academy', template: 'leads' });
  // The shop's orders, as the owner exports them: customers kept as keyed hashes (D-083).
  await importOrderCsv(w.harness.db, shop.tenantId, Buffer.from(DEMO_ORDERS_CSV), {
    pepper: w.deps.pepper,
  });
  await setAlertEmail(w.harness.db, academy.tenantId, academy.botId, OWNER);
  queues = createQueues(connection, prefix);
  workers = startJobWorkers({
    connection,
    queues,
    aiDebounceMs: 100,
    // The housekeeping job (owner emails) runs when a test queues it, for these accounts only.
    maintenance: { pool, onlyTenants: [shop.tenantId, academy.tenantId] },
    core: { ...w.deps, llm, mailer },
    logger: createLogger({ service: 'worker-test', level: 'silent' }),
  });
});

afterAll(async () => {
  await workers.close();
  for (const queue of [queues.events, queues.ai, queues.outbound, queues.maintenance]) {
    await queue.obliterate({ force: true });
  }
  await queues.close();
  await connection.quit();
  await pool.end();
  await w.close();
});

const inAccount = <T>(bot: WebTestBot, work: (tx: TenantTx) => Promise<T>) =>
  withTenant(w.harness.db, bot.tenantId, work);
/** What a visitor sees of one of our fixed texts (stored as HTML, shown as plain text). */
const shown = (html: string) => web.webTextFromHtml(html);

interface Chat {
  bot: WebTestBot;
  session: webChat.StartedWebSession;
}

const visitorId = () => randomBytes(18).toString('base64url');

/** An anonymous visitor: on the shop's site, or on the bot's link page (Replyo's own origin). */
async function visit(bot: WebTestBot, where: 'site' | 'link'): Promise<Chat> {
  const session = await webChat.startWebSession(w.harness.db, {
    tenantId: bot.tenantId,
    botId: bot.botId,
    identity: { kind: 'visitor', visitorId: visitorId() },
    origin: where === 'site' ? SHOP : REPLYO,
    ...(where === 'link' ? { requireLive: true } : {}),
  });
  return { bot, session };
}

/**
 * A customer logged in on the shop: its server signs a short identity token with the bot's
 * identity secret (examples/shop/app/api/replyo-token/route.ts), and the chat API checks it
 * before the chat starts (POST /v1/sessions).
 */
async function logIn(customer: typeof ASHA): Promise<Chat> {
  const token = webChat.signIdentityToken(
    { sub: customer.id, email: customer.email, phone: customer.phone, name: customer.name },
    shop.identitySecret!,
  );
  const secrets = await inAccount(shop, (tx) =>
    webChat.liveIdentitySecrets(tx, w.deps.keyring, shop.botId),
  );
  const verified = webChat.verifyIdentityToken(token, secrets, {
    audience: [shop.botId, shop.handle],
  });
  if (!verified.ok) throw new Error(`identity token refused: ${verified.reason}`);
  const session = await webChat.startWebSession(w.harness.db, {
    tenantId: shop.tenantId,
    botId: shop.botId,
    identity: { kind: 'user', user: verified.user },
    origin: SHOP,
  });
  return { bot: shop, session };
}

/**
 * What the chat API does with a visitor's message: save it, then queue it (D-003). Returns the
 * reply once the worker has answered and delivered it.
 */
async function say(chat: Chat, text: string): Promise<webChat.WebMessage> {
  const { bot, session } = chat;
  const [sender] = await inAccount(bot, (tx) =>
    tx.select().from(schema.contacts).where(eq(schema.contacts.id, session.contactId)),
  );
  const clientMessageId = `m-${randomBytes(8).toString('hex')}`;
  const recorded = await webChat.recordWebMessage(w.harness.db, {
    tenantId: bot.tenantId,
    channelId: session.channelId,
    sender: sender!,
    clientMessageId,
    text,
  });
  if (recorded.status !== 'saved') throw new Error(`not saved: ${recorded.status}`);
  await enqueueEvent(queues, { tenantId: bot.tenantId, eventId: recorded.eventId });
  return waitFor(
    async () => {
      const { messages } = await webChat.webHistory(
        w.harness.db,
        bot.tenantId,
        session.conversationId,
        { limit: 10 },
      );
      // Newest first: the reply is the message just before the visitor's.
      const at = messages.findIndex((m) => m.clientMessageId === clientMessageId);
      const reply = at > 0 ? messages[at - 1] : undefined;
      if (!reply) return undefined;
      const [row] = await inAccount(bot, (tx) =>
        tx
          .select({ status: schema.messages.status })
          .from(schema.messages)
          .where(eq(schema.messages.id, reply.id)),
      );
      return row?.status === 'sent' ? reply : undefined;
    },
    { what: `the reply to "${text}"`, timeoutMs: 10_000 },
  );
}

async function history(chat: Chat) {
  const { messages } = await webChat.webHistory(
    w.harness.db,
    chat.bot.tenantId,
    chat.session.conversationId,
  );
  return messages.reverse();
}

async function toolCallsOf(chat: Chat) {
  return inAccount(chat.bot, (tx) =>
    tx
      .select({ tool: schema.toolCalls.tool, outcome: schema.toolCalls.outcome })
      .from(schema.toolCalls)
      .where(eq(schema.toolCalls.conversationId, chat.session.conversationId))
      .orderBy(schema.toolCalls.createdAt),
  );
}

describe('order status in the shop, logged in: no phone step (TRACKS contract 1)', () => {
  it('answers "where is my order?" with their own orders, matched by the phone and email the shop vouched for', async () => {
    const asha = await logIn(ASHA);
    const [contact] = await inAccount(shop, (tx) =>
      tx.select().from(schema.contacts).where(eq(schema.contacts.id, asha.session.contactId)),
    );
    expect(verifiedIdentityOf(contact!)).toEqual({
      userId: ASHA.id,
      email: ASHA.email,
      phoneE164: ASHA.phone,
    });

    const reply = await say(asha, 'where is my order?');
    expect(reply.author).toBe('bot');
    // #1042 is on her phone, #1044 on her email; the others are Ravi's and Meera's.
    expect(reply.text).toContain('#1042');
    expect(reply.text).toContain('Shipped: on its way');
    expect(reply.text).toContain('https://track.example/AWB1042');
    expect(reply.text).toContain('#1044');
    expect(reply.text).toContain('Out for delivery today');
    expect(reply.text).not.toMatch(/#1043|#1045|#1046/);
    // The first answer is the order: nothing asked her to share a phone or to log in.
    const said = (await history(asha)).map((m) => `${m.author}: ${m.text}`);
    expect(said).toEqual(['visitor: where is my order?', `bot: ${reply.text}`]);
    expect(await toolCallsOf(asha)).toEqual([{ tool: 'list_my_recent_orders', outcome: 'ok' }]);

    // Delivered as a live event, like every web reply (D-064).
    const events = await w.reader.after(
      { tenantId: shop.tenantId, conversationId: asha.session.conversationId },
      '0-0',
    );
    expect(events.map((e) => e.event)).toContainEqual({ type: 'message', messageId: reply.id });
  });

  it('answers about one order by its number, and someone else’s order is "not found" like a missing one (EC-F02)', async () => {
    const ravi = await logIn(RAVI);
    const own = await say(ravi, 'what is the status of order #1043?');
    expect(own.text).toContain('found: true');
    expect(own.text).toContain('#1043');
    expect(own.text).toContain('Packed and ready to ship');

    const ashas = await say(ravi, 'and order 1042?');
    const missing = await say(ravi, 'order #9999?');
    expect(ashas.text).toContain('found: false');
    expect(ashas.text).not.toMatch(/Shipped|AWB1042|Indigo/);
    expect(ashas.text).toBe(missing.text);
  });

  it('asks an anonymous visitor to log in, or continue on WhatsApp, and shows no order (EC-P03)', async () => {
    const visitor = await visit(shop, 'site');
    const loginText = shown(texts.loginForOrders('en', 'Kurta Corner'));
    expect((await say(visitor, 'where is my order?')).text).toBe(loginText);
    expect((await say(visitor, 'status of order #1042?')).text).toBe(loginText);
    const replies = (await history(visitor)).filter((m) => m.author === 'bot');
    expect(replies.map((m) => m.text).join('\n')).not.toMatch(/#104|Shipped|Packed|AWB/);
    // The tools ran, and found no one to look orders up for.
    expect(await toolCallsOf(visitor)).toEqual([
      { tool: 'list_my_recent_orders', outcome: 'ok' },
      { tool: 'get_order_status', outcome: 'ok' },
    ]);
  });
});

const toolResults = (request: LlmRequest) =>
  request.messages.flatMap((m) => (m.role === 'tool' ? [m.content] : []));

async function leadOf(chat: Chat) {
  const [lead] = await inAccount(chat.bot, (tx) =>
    tx
      .select()
      .from(schema.leads)
      .where(eq(schema.leads.conversationId, chat.session.conversationId)),
  );
  return lead;
}

describe('a lead from a link page (D-087, D-088)', () => {
  const consentLine = () => shown(texts.leadConsentLine('en', 'Spoken English Academy'));

  it('asks once under the consent line, saves the details after the answer, and emails the owner', async () => {
    const chat = await visit(academy, 'link');
    const asked = await say(chat, "I'm interested in the spoken English course");
    expect(asked.text.endsWith(consentLine())).toBe(true);
    // The ask is recorded with the message that showed the line; nothing personal yet.
    expect(await leadOf(chat)).toMatchObject({
      status: 'asked',
      name: null,
      phoneE164: null,
      email: null,
      consentMessageId: asked.id,
      consentVersion: texts.LEAD_CONSENT_VERSION,
      consentedAt: null,
    });

    const thanked = await say(chat, 'Asha here, 98765 43210');
    expect(thanked.text).toContain('status: saved');
    const lead = await leadOf(chat);
    expect(lead).toMatchObject({ status: 'saved', phoneE164: '+919876543210' });
    expect(lead?.consentedAt).toBeInstanceOf(Date);
    // The owner's leads list (`pnpm replyo leads`) shows where it came from.
    expect(await listLeads(w.harness.db, academy.tenantId, academy.botId)).toEqual([
      expect.objectContaining({ id: lead!.id, phone: '+919876543210', channel: 'web' }),
    ]);

    // Asked only once: more interest doesn't bring the line back.
    const again = await say(chat, "I'd like to join the weekend batch too");
    expect(again.text).not.toContain(consentLine());

    // The owner hears about it from the outbox, sent by the worker's housekeeping job.
    await queues.maintenance.add('skills-housekeeping', {});
    const email = await waitFor(() => emails.find((e) => e.text.includes('+919876543210')), {
      what: 'the owner email',
    });
    expect(email).toMatchObject({
      to: OWNER,
      subject: 'New lead for Spoken English Academy: +919876543210',
    });
    expect(email.text).toContain('Phone: +919876543210');
    expect(email.text).toContain('Chat: the web chat');
    const [notification] = await inAccount(academy, (tx) =>
      tx
        .select()
        .from(schema.notifications)
        .where(
          and(eq(schema.notifications.kind, 'lead'), eq(schema.notifications.subjectId, lead!.id)),
        ),
    );
    expect(notification).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('never saves without consent: a number before the line is kept out, and a no is final (EC-Q80, EC-Q82)', async () => {
    const chat = await visit(academy, 'link');
    const asked = await say(chat, 'call me at 98111 11111, I want admission');
    expect(asked.text.endsWith(consentLine())).toBe(true);
    expect(await leadOf(chat)).toMatchObject({ status: 'asked', phoneE164: null });

    // They say no: the AI records it.
    respond = (request) =>
      request.output.name !== 'bot_reply'
        ? defaultMockReply(request)
        : toolResults(request).length === 0
          ? { toolCalls: [{ name: 'capture_lead', arguments: { step: 'declined' } }] }
          : {
              reply: 'No problem!',
              no_reply: false,
              needs_human: false,
              not_sure: false,
              sources: [],
            };
    try {
      await say(chat, "no, please don't call me");
    } finally {
      respond = undefined;
    }
    expect(await leadOf(chat)).toMatchObject({ status: 'declined', phoneE164: null });

    // A number afterwards changes nothing, and the owner hears nothing.
    await say(chat, 'my number is 98111 11111');
    expect(await leadOf(chat)).toMatchObject({ status: 'declined', phoneE164: null });
    const lead = await leadOf(chat);
    expect(
      await inAccount(academy, (tx) =>
        tx.select().from(schema.notifications).where(eq(schema.notifications.subjectId, lead!.id)),
      ),
    ).toEqual([]);
  });
});
