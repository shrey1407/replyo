/**
 * Accounts with many bots (D-051) and bot types as presets (D-050): what each type starts with,
 * the rules a type allows, and two bots of one account living side by side.
 */
import { randomBytes } from 'node:crypto';
import { createPool, schema, withTenant } from '@replyo/db';
import { randomToken } from '@replyo/crypto';
import { uuidv7 } from '@replyo/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newPhoneNumberId } from '../../../test/fake-telegram.js';
import { createHarness, type Harness, type TestBusiness } from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { createTestTenant } from '../../../test/tenants.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import type { BotError, WhatsAppConnectError } from '../src/index.js';
import {
  connectWhatsAppNumber,
  createBot,
  handleIsLocked,
  resolveBotHandle,
  texts,
  updateBot,
  webChat,
} from '../src/index.js';

const hex = () => randomBytes(4).toString('hex');

let h: Harness;
let personCounter = 860_000_000;
const pool = createPool(testUrls.app, { applicationName: 'test-bots', max: 2, onError: () => {} });
const newPerson = () => ({ userId: (personCounter += 1) });

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
  await pool.end();
});

const failure = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (err: unknown) => err as BotError,
  );

const sentTo = (business: TestBusiness, person: { userId: number }) =>
  business.sent().filter((s) => String(s.params.chat_id) === String(person.userId));

async function consented(business: TestBusiness, person = newPerson()) {
  await business.receive(textUpdate('/start', person));
  const notice = sentTo(business, person).at(-1);
  await business.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  return person;
}

describe('creating and changing bots', () => {
  it('starts each type from its preset, with a readable handle', async () => {
    const tenantId = await createTestTenant(h.db);
    const qa = await createBot(h.db, tenantId, { name: 'Course Help!', template: 'qa' });
    expect(qa).toMatchObject({ template: 'qa', grounded: true, skills: {}, status: 'live' });
    expect(qa.handle).toMatch(/^course-help-[0-9a-f]{6}$/);

    const care = await createBot(h.db, tenantId, { name: 'Care', template: 'support' });
    expect(care.skills).toEqual({ handoff: true, tickets: true, orders: true });
    const leads = await createBot(h.db, tenantId, { name: 'Leads', template: 'leads' });
    expect(leads.skills).toEqual({ leads: true });
    const scratch = await createBot(h.db, tenantId, { name: 'Tutor', template: 'custom' });
    expect(scratch.grounded).toBe(false);
  });

  it('only lets start-from-scratch bots answer from general knowledge (D-050)', async () => {
    const tenantId = await createTestTenant(h.db);
    const err = await failure(
      createBot(h.db, tenantId, { name: 'FAQ', template: 'qa', grounded: false }),
    );
    expect(err?.code).toBe('general_knowledge_not_allowed');
  });

  it("re-applies the new type's preset on a type change; the handle and history stay (EC-Q01)", async () => {
    const tenantId = await createTestTenant(h.db);
    const bot = await createBot(h.db, tenantId, { name: 'Shop', template: 'qa' });
    const changed = await updateBot(h.db, tenantId, bot.id, { template: 'support' });
    expect(changed).toMatchObject({ handle: bot.handle, skills: { handoff: true } });
    const tweaked = await updateBot(h.db, tenantId, bot.id, { skills: { orders: false } });
    expect(tweaked.skills).toEqual({ handoff: true, tickets: true, orders: false });
  });

  it('refuses a taken handle, and bad input, with a reason the owner can act on', async () => {
    const tenantId = await createTestTenant(h.db);
    const first = await createBot(h.db, tenantId, { name: 'One', template: 'qa' });
    const taken = await failure(
      createBot(h.db, tenantId, { name: 'Two', template: 'qa', handle: first.handle }),
    );
    expect(taken?.code).toBe('handle_taken');
    const bad = await failure(createBot(h.db, tenantId, { name: '', template: 'qa' }));
    expect(bad).toMatchObject({
      code: 'invalid_input',
      message: expect.stringContaining('name') as unknown,
    });
  });

  it('finds a bot by its public handle, across accounts, and nothing for a bad one', async () => {
    const tenantId = await createTestTenant(h.db);
    const bot = await createBot(h.db, tenantId, { name: 'Lookup', template: 'qa' });
    await expect(resolveBotHandle(pool, bot.handle)).resolves.toEqual({
      tenantId,
      botId: bot.id,
      status: 'live',
    });
    await expect(resolveBotHandle(pool, 'no-such-bot-anywhere')).resolves.toBeUndefined();
    await expect(resolveBotHandle(pool, "x' OR '1'='1")).resolves.toBeUndefined();
  });

  it("can't change a deleted bot, least of all make it live again", async () => {
    const tenantId = await createTestTenant(h.db);
    const bot = await createBot(h.db, tenantId, { name: 'Gone', template: 'qa' });
    await withTenant(h.db, tenantId, (tx) =>
      tx
        .update(schema.bots)
        .set({ deletedAt: new Date(), status: 'paused' })
        .where(eq(schema.bots.id, bot.id)),
    );
    const refused = await failure(updateBot(h.db, tenantId, bot.id, { status: 'live' }));
    expect(refused?.code).toBe('not_found');
    // Its link, its chat by handle and the command line no longer find it (0024).
    await expect(resolveBotHandle(pool, bot.handle)).resolves.toBeUndefined();
    const [row] = await withTenant(h.db, tenantId, (tx) =>
      tx.select().from(schema.bots).where(eq(schema.bots.id, bot.id)),
    );
    expect(row?.status).toBe('paused');
  });

  it("keeps a draft's handle free until anyone outside its team can have its link (D-119)", async () => {
    const tenantId = await createTestTenant(h.db);
    const bot = await createBot(h.db, tenantId, { name: 'Tea', template: 'qa', status: 'draft' });
    // The team's test chat makes the web channel, but nobody else can reach a draft.
    await webChat.startTestChat(h.db, {
      tenantId,
      botId: bot.id,
      userId: uuidv7(),
      name: 'Asha',
      origin: 'https://dashboard.replyo.test',
    });
    await expect(handleIsLocked(h.db, tenantId, bot.id)).resolves.toBe(false);
    const moved = await updateBot(h.db, tenantId, bot.id, { handle: `tea-${hex()}` });
    // A visitor on its web channel (a bot made a draft again before D-119) fixes it.
    await withTenant(h.db, tenantId, async (tx) => {
      const [web] = await tx
        .select({ id: schema.channels.id })
        .from(schema.channels)
        .where(eq(schema.channels.botId, bot.id));
      await tx
        .insert(schema.contacts)
        .values({ tenantId, channelId: web!.id, externalId: `visitor:${hex()}` });
    });
    await expect(handleIsLocked(h.db, tenantId, bot.id)).resolves.toBe(true);
    const refused = await failure(updateBot(h.db, tenantId, bot.id, { handle: `tea-${hex()}` }));
    expect(refused?.code).toBe('handle_locked');
    // Everything else still changes, with the handle sent as it is.
    await expect(
      updateBot(h.db, tenantId, bot.id, { name: 'Tea Help', handle: moved.handle }),
    ).resolves.toMatchObject({ name: 'Tea Help', handle: moved.handle });
  });

  it('fixes the handle once a bot has been live, and never lets it become a draft again', async () => {
    const tenantId = await createTestTenant(h.db);
    const bot = await createBot(h.db, tenantId, { name: 'Steps', template: 'qa', status: 'draft' });
    await expect(handleIsLocked(h.db, tenantId, bot.id)).resolves.toBe(false);
    // Going live with a new handle at once is fine: nobody had the old one.
    const live = await updateBot(h.db, tenantId, bot.id, {
      status: 'live',
      handle: `steps-${hex()}`,
    });
    expect(live.status).toBe('live');
    await expect(handleIsLocked(h.db, tenantId, bot.id)).resolves.toBe(true);
    await updateBot(h.db, tenantId, bot.id, { status: 'paused' });
    const back = await failure(updateBot(h.db, tenantId, bot.id, { status: 'draft' }));
    expect(back?.code).toBe('invalid_input');
    await expect(handleIsLocked(h.db, tenantId, bot.id)).resolves.toBe(true);
  });
});

describe('one account, two bots (D-051)', () => {
  it('runs two bots of different types on two Telegram bots, each with its own profile and skills', async () => {
    const store = await h.business('Kurta Corner'); // a customer-care bot
    await store.query((tx) =>
      tx
        .update(schema.bots)
        .set({ description: 'Cotton kurtas, delivered in 3-5 days.' })
        .where(eq(schema.bots.id, store.replyoBotId)),
    );
    const faqBot = await createBot(h.db, store.tenantId, {
      name: 'Kurta Corner FAQ',
      template: 'qa',
      description: 'Store hours: 10 am to 8 pm, every day.',
      fallbackContact: 'hello@kurtacorner.example',
    });
    const faq = await h.telegramBot(store.tenantId, faqBot.id);

    // Both channels are live: one per bot, not one per account.
    const live = await store.query((tx) =>
      tx.select().from(schema.channels).where(eq(schema.channels.status, 'active')),
    );
    expect(live.map((c) => c.botId).sort()).toEqual([store.replyoBotId, faqBot.id].sort());

    // The care bot offers a person; the Q&A bot doesn't.
    const asha = newPerson();
    await store.receive(textUpdate('/start', asha));
    await faq.receive(textUpdate('/start', asha));
    expect(buttonsOf(sentTo(store, asha).at(-1))).toHaveLength(2);
    expect(buttonsOf(sentTo(faq, asha).at(-1))).toHaveLength(1);
    expect(sentTo(faq, asha).at(-1)?.text).not.toContain('person');

    // Each answers from its own profile.
    const before = h.llm.requests.length;
    await consented(store, asha);
    await consented(faq, asha);
    await store.receive(textUpdate('delivery time?', asha));
    await faq.receive(textUpdate('are you open on Sunday?', asha));
    const [storeCall, faqCall] = h.llm.requests.slice(before);
    expect(storeCall?.system).toContain('customer-care assistant for Kurta Corner');
    expect(storeCall?.system).toContain('delivered in 3-5 days');
    expect(storeCall?.system).not.toContain('Store hours');
    expect(faqCall?.system).toContain("Kurta Corner FAQ's Q&A assistant");
    expect(faqCall?.system).toContain('Store hours: 10 am to 8 pm');
    expect(faqCall?.system).toContain('hello@kurtacorner.example');

    // Conversations know their bot.
    const conversations = await store.query((tx) => tx.select().from(schema.conversations));
    expect(new Set(conversations.map((c) => c.botId))).toEqual(
      new Set([store.replyoBotId, faqBot.id]),
    );
  });
});

describe('a bot without handoff (EC-Q03)', () => {
  it('answers /human with the owner contact, and the chat stays with the AI', async () => {
    const faq = await h.business('Yoga Studio', {
      template: 'qa',
      fallbackContact: 'call 98450 00000',
    });
    const ravi = await consented(faq);
    await faq.receive(textUpdate('/human', ravi));
    expect(sentTo(faq, ravi).at(-1)?.text).toBe(
      texts.noHandoffText('en', 'Yoga Studio', 'call 98450 00000'),
    );
    await faq.receive(textUpdate('/help', ravi));
    expect(sentTo(faq, ravi).at(-1)?.text).not.toContain('/human');

    // The mock AI hears a request for a person; with no person behind the bot, it shares the contact.
    const result = await faq.receive(textUpdate('I want to talk to a real person', ravi));
    expect(result.ai[0]).toMatchObject({ status: 'replied', reason: 'no_handoff' });
    expect(sentTo(faq, ravi).at(-1)?.text).toContain('call 98450 00000');
    const [conversation] = await faq.query((tx) => tx.select().from(schema.conversations));
    expect(conversation?.mode).toBe('ai');
  });
});

it('a paused bot keeps saving messages but stays quiet (EC-Q07)', async () => {
  const shop = await h.business('Paused Shop');
  const meera = await consented(shop);
  await updateBot(h.db, shop.tenantId, shop.replyoBotId, { status: 'paused' });
  const before = h.llm.requests.length;
  const sent = sentTo(shop, meera).length;
  const result = await shop.receive(textUpdate('hello?', meera));
  expect(result.ai[0]).toMatchObject({ status: 'skipped', reason: 'bot_not_live' });
  expect(h.llm.requests).toHaveLength(before);
  expect(sentTo(shop, meera)).toHaveLength(sent);
});

it("a Telegram bot moved to another of the account's bots takes its chats along", async () => {
  const shop = await h.business('Mover');
  const person = newPerson();
  await shop.receive(textUpdate('/start', person));
  const other = await createBot(h.db, shop.tenantId, { name: 'Mover 2', template: 'qa' });
  // Reconnect the same Telegram bot, this time to the other Replyo bot.
  const { connectTelegramBot } = await import('../src/index.js');
  const { fakeBotToken } = await import('../../../test/fake-telegram.js');
  await connectTelegramBot({
    ...h.deps,
    tenantId: shop.tenantId,
    botId: other.id,
    token: fakeBotToken(shop.botId),
    transport: 'polling',
  });
  const [channel] = await shop.query((tx) =>
    tx.select().from(schema.channels).where(eq(schema.channels.id, shop.channelId)),
  );
  expect(channel?.botId).toBe(other.id);
  const conversations = await shop.query((tx) => tx.select().from(schema.conversations));
  expect(conversations.every((c) => c.botId === other.id)).toBe(true);
});

describe("WhatsApp only takes bots about the owner's own business (EC-Q05)", () => {
  const connect = (tenantId: string, botId: string) =>
    connectWhatsAppNumber({
      ...h.deps,
      graphBaseUrl: h.telegram.graphBaseUrl,
      apiVersion: 'v27.0',
      tenantId,
      botId,
      phoneNumberId: newPhoneNumberId(),
      wabaId: '812345678',
      accessToken: `fake-${randomToken(24)}`,
      appSecret: randomBytes(16).toString('hex'),
    });

  it('refuses to connect a start-from-scratch bot', async () => {
    const tenantId = await createTestTenant(h.db);
    const tutor = await createBot(h.db, tenantId, { name: 'Tutor', template: 'custom' });
    const err = await connect(tenantId, tutor.id).then(
      () => undefined,
      (e: unknown) => e as WhatsAppConnectError,
    );
    expect(err?.code).toBe('bot_type_not_allowed');
  });

  it('refuses to turn a bot with a WhatsApp number into a start-from-scratch bot', async () => {
    const tenantId = await createTestTenant(h.db);
    await connect(tenantId, tenantId);
    const err = await failure(updateBot(h.db, tenantId, tenantId, { template: 'custom' }));
    expect(err?.code).toBe('whatsapp_not_allowed');
  });
});
