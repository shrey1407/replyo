/**
 * Orders and products (Phase 5, milestone 2; D-013, D-015, D-036, D-048): "where's my order?"
 * end to end on the fake Telegram, WhatsApp and the web's identity; the order CSV, Shopify
 * (against a fake) and a business's own API (a sample store); lookup limits; products — against
 * real Postgres, with the mock LLM.
 */
import { randomBytes } from 'node:crypto';
import { MockLlmProvider, type LlmRequest } from '@replyo/llm';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  schema,
  skillServices,
  type Harness,
  type TestBusiness,
} from '../../../test/harness.js';
import { createTestBot } from '../../../test/tenants.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  botProfile,
  composeAnswer,
  connectOrderSource,
  createSafeFetcher,
  createToolbox,
  FetchRefusedError,
  getBot,
  importOrderCsv,
  importProductCsv,
  OrderConnectError,
  orderSourceStatus,
  ownApiOrderSource,
  searchProducts,
  texts,
  type ToolChat,
  type Toolbox,
} from '../src/index.js';

let h: Harness;
let shop: TestBusiness;
let personCounter = 840_000_000;
let messageCounter = 7_000_000;
const newPerson = () => ({ userId: (personCounter += 1), languageCode: 'en' });
type Person = ReturnType<typeof newPerson>;

const ASHA = '+919876543210';
const RAVI = '+919811111111';
const ORDERS_CSV = Buffer.from(
  [
    'Order Number,Phone,Email,Status,Tracking URL,Courier,Items,Order Date',
    '#1042,98765 43210,asha@example.in,Shipped,https://track.example/AWB1042,Delhivery,Blue kurta,2026-11-20',
    '#1043,+91 98111 11111,ravi@example.in,Packed,,,Cotton shirt,2026-11-21',
    '#1044,98765 43210,,COD pending,,,Red dupatta,2026-11-22',
  ].join('\n'),
);

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Kurta Corner');
  await importOrderCsv(h.db, shop.tenantId, ORDERS_CSV, { pepper: h.deps.pepper });
});
afterAll(async () => {
  await h.close();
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

/** Telegram's update for a shared contact card: the sender's own unless `owner` says not. */
function contactUpdate(phone: string, person: Person, owner = person.userId) {
  return {
    message: {
      message_id: (messageCounter += 1),
      date: Math.floor(Date.now() / 1000),
      chat: { id: person.userId, type: 'private' },
      from: { id: person.userId, is_bot: false, first_name: 'Asha', language_code: 'en' },
      contact: { phone_number: phone, first_name: 'Asha', user_id: owner },
    },
  };
}

const sentTo = (business: TestBusiness, person: Person) =>
  business.sent().filter((s) => String(s.params.chat_id) === String(person.userId));
const lastTo = (business: TestBusiness, person: Person) => sentTo(business, person).at(-1)!;

async function contactOf(business: TestBusiness, person: Person) {
  const [contact] = await business.query((tx) =>
    tx
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.externalId, String(person.userId))),
  );
  return contact!;
}

/** A person who agreed and shared their phone with Telegram's button. */
async function verified(business: TestBusiness, phone = ASHA) {
  const person = await consented(business);
  await business.receive(contactUpdate(phone.replace('+', ''), person), { ai: false });
  return person;
}

const SHARE_KEYBOARD = {
  keyboard: [[{ text: 'Share my phone number', request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
};

describe('"where\'s my order?" on Telegram (D-036)', () => {
  it('asks for the phone with Telegram’s button, then answers with the right order', async () => {
    const asha = await consented(shop);
    const asked = await shop.receive(textUpdate('where is my order?', asha));
    expect(asked.ai[0]).toMatchObject({ status: 'replied', reason: 'identity_needed' });
    expect(lastTo(shop, asha).text).toBe(texts.sharePhoneAsk('en', 'Kurta Corner'));
    expect(lastTo(shop, asha).params.reply_markup).toEqual(SHARE_KEYBOARD);

    const shared = await shop.receive(contactUpdate('919876543210', asha));
    expect(shared.ai[0]?.status).toBe('replied');
    const answer = lastTo(shop, asha);
    expect(answer.text).toContain('#1042');
    expect(answer.text).toContain('Shipped');
    expect(answer.text).toContain('https://track.example/AWB1042');
    expect(answer.text).toContain('#1044');
    expect(answer.text).not.toContain('#1043');
    expect(answer.params.reply_markup).toEqual({ remove_keyboard: true });

    const contact = await contactOf(shop, asha);
    expect(contact.phoneE164).toBe(ASHA);
    expect(contact.phoneVerifiedAt).toBeInstanceOf(Date);
    expect(contact.phoneHash).toHaveLength(32);
  });

  it('gives the same "not found" for another customer’s order as for a missing one (EC-F02)', async () => {
    const asha = await verified(shop);
    await shop.receive(textUpdate('status of order #1043?', asha));
    const someoneElses = lastTo(shop, asha).text;
    await shop.receive(textUpdate('status of order #9999?', asha));
    const missing = lastTo(shop, asha).text;
    expect(someoneElses).toContain('found: false');
    expect(someoneElses).toBe(missing);
    await shop.receive(textUpdate('status of order 1042?', asha));
    expect(lastTo(shop, asha).text).toContain('found: true');
  });

  it('never counts a forwarded contact card, or someone else’s (EC-N24, T-29)', async () => {
    const asha = await consented(shop);
    await shop.receive(textUpdate('where is my order?', asha));
    await shop.receive(contactUpdate('919811111111', asha, asha.userId + 99));
    expect(lastTo(shop, asha).text).toBe(texts.sharePhoneNotOwn('en'));
    expect(lastTo(shop, asha).params.reply_markup).toEqual(SHARE_KEYBOARD);
    expect((await contactOf(shop, asha)).phoneVerifiedAt).toBeNull();
  });

  it('never counts a number typed in a message', async () => {
    const asha = await consented(shop);
    const result = await shop.receive(
      textUpdate('my number is 9876543210, where is my order?', asha),
    );
    expect(result.ai[0]?.reason).toBe('identity_needed');
    expect(lastTo(shop, asha).text).not.toContain('#1042');
  });

  it('takes a number off an older Telegram contact when another account verifies it (T-24)', async () => {
    const old = await verified(shop, '+919822222222');
    const fresh = await verified(shop, '+919822222222');
    expect((await contactOf(shop, old)).phoneE164).toBeNull();
    expect((await contactOf(shop, fresh)).phoneE164).toBe('+919822222222');
  });

  it('reads the number Telegram shares as international: no Indian +91 on a foreign one', async () => {
    // Singapore's +65 9123 4567: ten digits, starting with 6, as Telegram sends it.
    const visitor = await verified(shop, '+6591234567');
    expect((await contactOf(shop, visitor)).phoneE164).toBe('+6591234567');
  });

  it('keeps the number on the same person’s chats with the account’s other bots', async () => {
    const kids = await h.telegramBot(
      shop.tenantId,
      await createTestBot(h.db, shop.tenantId, { name: 'Kurta Kids' }),
    );
    const asha = await consented(shop);
    await consented(kids, asha);
    for (const business of [shop, kids]) {
      await business.receive(contactUpdate('919833333333', asha), { ai: false });
    }
    const contacts = await shop.query((tx) =>
      tx
        .select({ channelId: schema.contacts.channelId, phone: schema.contacts.phoneE164 })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.externalId, String(asha.userId)),
            eq(schema.contacts.tenantId, shop.tenantId),
          ),
        ),
    );
    expect(contacts).toHaveLength(2);
    expect(contacts.every((c) => c.phone === '+919833333333')).toBe(true);
  });

  it('asks again after 90 days (EC-N26)', async () => {
    const asha = await verified(shop);
    await shop.query((tx) =>
      tx
        .update(schema.contacts)
        .set({ phoneVerifiedAt: sql`now() - interval '91 days'` })
        .where(eq(schema.contacts.externalId, String(asha.userId))),
    );
    const result = await shop.receive(textUpdate('where is my order?', asha));
    expect(result.ai[0]?.reason).toBe('identity_needed');
  });

  it('allows 5 lookups an hour per customer (EC-F03)', async () => {
    const asha = await verified(shop);
    for (let i = 0; i < 5; i += 1) await shop.receive(textUpdate(`order #${5000 + i}?`, asha));
    await shop.receive(textUpdate('order #5005?', asha));
    expect(lastTo(shop, asha).text).toBe("(mock AI) Sorry, I can't check that right now.");
    const contact = await contactOf(shop, asha);
    const calls = await shop.query((tx) =>
      tx.select().from(schema.toolCalls).where(eq(schema.toolCalls.contactId, contact.id)),
    );
    expect(calls.map((c) => c.outcome)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'limited']);
  });
});

describe('WhatsApp: the sender’s number is already verified', () => {
  it('answers "where\'s my order?" with no phone step', async () => {
    const wa = await h.whatsappBusiness('Kurta Corner WA');
    await importOrderCsv(h.db, wa.tenantId, ORDERS_CSV, { pepper: h.deps.pepper });
    await wa.receive({ from: '919876543210', text: 'hello' });
    await wa.receive({ from: '919876543210', text: 'where is my order?' });
    const text = wa.sent().at(-1)!.text;
    expect(text).toContain('#1042');
    expect(text).not.toContain('#1043');
  });
});

/** A customer's chat, as the AI turn describes it to the tools, with what the test says. */
async function chatFor(business: TestBusiness, overrides: Partial<ToolChat>): Promise<ToolChat> {
  const person = await consented(business);
  const result = await business.receive(textUpdate('hello', person), { ai: false });
  const conversationId = result.aiTurns[0]!.conversationId;
  const contact = await contactOf(business, person);
  return {
    conversationId,
    contactId: contact.id,
    channel: 'telegram',
    identity: {},
    language: 'en',
    ...overrides,
  };
}

const toolResults = (request: LlmRequest) =>
  request.messages.flatMap((m) => (m.role === 'tool' ? [m.content] : []));

/** Asks one tool through composeAnswer and returns what the tool said. */
async function lookUp(
  business: TestBusiness,
  call: { name: string; arguments: Record<string, unknown> },
  chat: ToolChat,
  tools: Toolbox = h.deps.tools!,
) {
  const llm = new MockLlmProvider({
    respond: (request) =>
      toolResults(request).length === 0
        ? { toolCalls: [call] }
        : { reply: 'ok', no_reply: false, needs_human: false, not_sure: false, sources: [] },
  });
  const bot = await business.query((tx) => getBot(tx, business.replyoBotId));
  const outcome = await composeAnswer(
    { ...h.deps, llm, tools },
    {
      tenantId: business.tenantId,
      botId: business.replyoBotId,
      bot: botProfile(bot!),
      channel: chat.channel,
      history: [],
      latest: [{ from: 'customer', kind: 'text', text: 'my order?' }],
      hasContent: false,
      chat,
    },
  );
  const said = llm.requests[1] ? toolResults(llm.requests[1])[0] : undefined;
  return { outcome, result: said ? (JSON.parse(said) as Record<string, unknown>) : undefined };
}

describe('the web (TRACKS contract 1)', () => {
  it('asks an anonymous visitor to log in', async () => {
    const chat = await chatFor(shop, { channel: 'web' });
    const { outcome, result } = await lookUp(
      shop,
      { name: 'list_my_recent_orders', arguments: {} },
      chat,
    );
    expect(result).toMatchObject({ status: 'identity_needed' });
    expect(outcome.effects?.identityNeeded).toBe('log_in');
  });

  it('finds a logged-in user’s orders by the email the owner’s server vouched for', async () => {
    const chat = await chatFor(shop, { channel: 'web', identity: { email: 'ravi@example.in' } });
    const { result } = await lookUp(
      shop,
      { name: 'get_order_status', arguments: { order_number: '1043' } },
      chat,
    );
    expect(result).toMatchObject({ found: true, order: { number: '#1043', status: 'packed' } });
  });
});

describe('order data stays out of search, and out of plain sight (D-013, D-083, EC-E17)', () => {
  it('keeps imported orders in their own table, customers only as keyed hashes', async () => {
    const [sources] = await shop.query((tx) =>
      tx.select({ n: sql<number>`count(*)::int` }).from(schema.kbSources),
    );
    expect(sources?.n).toBe(0);
    const rows = await shop.query((tx) => tx.select().from(schema.importedOrders));
    expect(rows).toHaveLength(3);
    const dump = JSON.stringify(
      rows.map((r) => ({
        ...r,
        phoneHash: r.phoneHash?.toString('latin1'),
        emailHash: r.emailHash?.toString('latin1'),
      })),
    );
    expect(dump).not.toMatch(/98765|asha@|ravi@/);
  });
});

const SHOP = 'kurta-corner.myshopify.com';
// Fake credentials, made at runtime so secret scanners never see one in the repo.
const fake = (prefix: string) => `${prefix}${randomBytes(12).toString('hex')}`;
const CLIENT_ID = fake('client-');
const CLIENT_SECRET = fake('secret-');
const WRONG_SECRET = fake('wrong-');
const LEGACY_TOKEN = fake('shpat_');
const shopifyOrder = (name: string, phone: string, extra: Record<string, unknown> = {}) => ({
  name,
  createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  cancelledAt: null,
  displayFinancialStatus: 'PENDING',
  displayFulfillmentStatus: 'FULFILLED',
  email: null,
  phone: null,
  paymentGatewayNames: ['Cash on Delivery (COD)'],
  shippingAddress: { phone },
  billingAddress: null,
  customer: { defaultEmailAddress: null, defaultPhoneNumber: { phoneNumber: phone } },
  fulfillments: [
    {
      displayStatus: 'IN_TRANSIT',
      estimatedDeliveryAt: '2026-11-28T00:00:00Z',
      trackingInfo: [{ company: 'Delhivery', number: 'AWB77', url: 'https://track.example/AWB77' }],
    },
  ],
  lineItems: { nodes: [{ name: 'Blue kurta', quantity: 1 }] },
  ...extra,
});

describe('Shopify (against the fake)', () => {
  let store: TestBusiness;
  const services = () => skillServices(h.telegram, h.deps.keyring, h.deps.pepper);

  beforeEach(async () => {
    store = await h.business('Shopify Shop');
    h.telegram.shopify.setShop(SHOP, {
      name: 'Kurta Corner',
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      orders: [shopifyOrder('#1042', ASHA), shopifyOrder('#1043', RAVI)],
    });
    await connectOrderSource(
      h.db,
      store.tenantId,
      {
        kind: 'shopify',
        shop: SHOP,
        credentials: {
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
        },
      },
      services(),
    );
  });

  it('trades the app’s client credentials for a token and reads orders live', async () => {
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const { result } = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: '1042' } },
      chat,
    );
    expect(result).toMatchObject({
      found: true,
      order: {
        number: '#1042',
        status: 'shipped',
        payment: 'cash on delivery: pay when it arrives',
        courier: 'Delhivery',
        tracking_url: 'https://track.example/AWB77',
        expected_delivery: '2026-11-28',
      },
    });
    expect(h.telegram.shopify.calls(SHOP).at(-1)).toMatchObject({
      operation: 'ReplyoOrderByName',
      query: 'name:#1042',
    });
    const other = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: '1043' } },
      chat,
    );
    expect(other.result).toMatchObject({ found: false });
    const recent = await lookUp(store, { name: 'list_my_recent_orders', arguments: {} }, chat);
    expect(recent.result).toMatchObject({ orders: [{ number: '#1042' }] });
  });

  it('never trusts a search to have filtered: Shopify ignores filters it doesn’t know', async () => {
    h.telegram.shopify.setShop(SHOP, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      orders: [shopifyOrder('#1043', RAVI), shopifyOrder('#1042', ASHA)],
      ignoreFilters: true,
    });
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const asked = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: '1043' } },
      chat,
    );
    expect(asked.result).toMatchObject({ found: false });
    const recent = await lookUp(store, { name: 'list_my_recent_orders', arguments: {} }, chat);
    expect(recent.result).toEqual({ orders: [expect.objectContaining({ number: '#1042' })] });
  });

  it('waits and retries once when Shopify throttles (EC-F04)', async () => {
    h.telegram.shopify.failNext(SHOP, { code: 'THROTTLED' });
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const { result } = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: '#1042' } },
      chat,
    );
    expect(result).toMatchObject({ found: true });
  });

  it('stops asking a store that revoked the app, and says so (EC-F05)', async () => {
    h.telegram.shopify.revoke(SHOP);
    h.telegram.shopify.setShop(SHOP, { orders: [] }); // no credentials work any more
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const first = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: '1042' } },
      chat,
    );
    expect(first.result).toMatchObject({ error: 'unavailable' });
    expect(await orderSourceStatus(h.db, store.tenantId)).toMatchObject({ status: 'failing' });
    const callsBefore = h.telegram.shopify.calls(SHOP).length;
    const second = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: '1042' } },
      chat,
    );
    expect(second.result).toMatchObject({ status: 'unavailable' });
    expect(h.telegram.shopify.calls(SHOP)).toHaveLength(callsBefore);
  });

  it('checks credentials before saving them, and takes an older custom app’s token', async () => {
    await expect(
      connectOrderSource(
        h.db,
        store.tenantId,
        {
          kind: 'shopify',
          shop: SHOP,
          credentials: {
            clientId: CLIENT_ID,
            clientSecret: WRONG_SECRET,
          },
        },
        services(),
      ),
    ).rejects.toMatchObject({ code: 'token_refused' });
    h.telegram.shopify.setShop(SHOP, {
      name: 'Legacy',
      accessToken: LEGACY_TOKEN,
      orders: [shopifyOrder('#7', ASHA)],
    });
    await expect(
      connectOrderSource(
        h.db,
        store.tenantId,
        { kind: 'shopify', shop: SHOP, credentials: { accessToken: LEGACY_TOKEN } },
        services(),
      ),
    ).resolves.toMatchObject({ kind: 'shopify', shopName: 'Legacy' });
    await expect(
      connectOrderSource(
        h.db,
        store.tenantId,
        {
          kind: 'shopify',
          shop: 'evil.example.com',
          credentials: { accessToken: LEGACY_TOKEN },
        },
        services(),
      ),
    ).rejects.toBeInstanceOf(OrderConnectError);
  });
});

describe('your own API: the sample store (D-048, D-085, T-38)', () => {
  let store: TestBusiness;
  let secret: string;

  beforeEach(async () => {
    store = await h.business('Own API Shop');
    const connected = await connectOrderSource(
      h.db,
      store.tenantId,
      { kind: 'api', endpoint: `${h.telegram.root}/sample-store/api` },
      skillServices(h.telegram, h.deps.keyring, h.deps.pepper),
    );
    secret = connected.secret!;
    h.telegram.sampleStore.reset();
    h.telegram.sampleStore.configure({
      secret,
      orders: [
        {
          number: 'KC-1042',
          status: 'Out for delivery',
          phone: ASHA,
          tracking_url: 'https://track.example/KC1042',
          items: [{ name: 'Blue kurta', quantity: 2 }],
          placed_at: new Date(Date.now() - 86_400_000).toISOString(),
        },
      ],
    });
  });

  it('answers "where\'s my order?" end to end, signing every request', async () => {
    const asha = await verified(store);
    await store.receive(textUpdate('where is my order KC-1042?', asha));
    const text = lastTo(store, asha).text;
    expect(text).toContain('KC-1042');
    expect(text).toContain('out_for_delivery');
    expect(text).toContain('Blue kurta ×2');
    expect(h.telegram.sampleStore.requests).toEqual([
      { path: '/sample-store/api/orders/KC-1042', signed: true },
    ]);
    await store.receive(textUpdate('where is my order?', asha));
    expect(lastTo(store, asha).text).toContain('KC-1042');
    expect(h.telegram.sampleStore.requests.at(-1)?.path).toMatch(
      /^\/sample-store\/api\/orders\?phone=%2B919876543210&since=\d{4}-\d{2}-\d{2}$/,
    );
  });

  it('never shows an order the API got wrong: the core matches the customer itself', async () => {
    h.telegram.sampleStore.configure({ secret, mode: 'wrong_customer' });
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const asked = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: '1' } },
      chat,
    );
    expect(asked.result).toMatchObject({ found: false });
    const recent = await lookUp(store, { name: 'list_my_recent_orders', arguments: {} }, chat);
    expect(recent.result).toMatchObject({ orders: [] });
  });

  it.each([
    ['malformed', 'error'],
    ['redirect', 'error'],
  ] as const)('says it can’t check when the API answers %s', async (mode, outcome) => {
    h.telegram.sampleStore.configure({ secret, mode });
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const { result } = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: 'KC-1042' } },
      chat,
    );
    expect(result).toMatchObject({ error: 'unavailable' });
    const [call] = await store.query((tx) =>
      tx
        .select()
        .from(schema.toolCalls)
        .where(eq(schema.toolCalls.conversationId, chat.conversationId)),
    );
    expect(call?.outcome).toBe(outcome);
  });

  it('stops waiting at the tool’s time limit', async () => {
    h.telegram.sampleStore.configure({ secret, mode: 'slow' });
    const tools = createToolbox({
      timeoutMs: 300,
      services: skillServices(h.telegram, h.deps.keyring, h.deps.pepper),
    });
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const started = Date.now();
    const { result } = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: 'KC-1042' } },
      chat,
      tools,
    );
    expect(result).toMatchObject({ error: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('is refused by the API when the signature is wrong', async () => {
    h.telegram.sampleStore.configure({ secret: 'not-the-secret' });
    const chat = await chatFor(store, {
      identity: { phoneE164: ASHA },
      phoneVerifiedAt: new Date(),
    });
    const { result } = await lookUp(
      store,
      { name: 'get_order_status', arguments: { order_number: 'KC-1042' } },
      chat,
    );
    expect(result).toMatchObject({ error: 'unavailable' });
    expect(h.telegram.sampleStore.requests.at(-1)?.signed).toBe(false);
  });

  it('calls https only, and only public addresses (SSRF)', async () => {
    await expect(
      connectOrderSource(
        h.db,
        store.tenantId,
        { kind: 'api', endpoint: 'http://shop.example/api' },
        {},
      ),
    ).rejects.toMatchObject({ code: 'invalid_endpoint' });
    const source = ownApiOrderSource({
      endpoint: 'https://169.254.169.254/latest',
      secret: 'x',
      fetcher: createSafeFetcher(),
    });
    await expect(
      source.find({ key: '1', digits: '1', typed: '1' }, AbortSignal.timeout(2_000)),
    ).rejects.toBeInstanceOf(FetchRefusedError);
  });
});

describe('products (D-013, D-084, EC-E12)', () => {
  const PRODUCTS = Buffer.from(
    [
      'Name,SKU,Price,Stock,URL',
      'Blue cotton kurta,K-101,"₹1,299.00",12,https://shop.example/k101',
      'Silk kurta,K-201,"₹2,499",3,https://shop.example/k201',
      'Linen kurta,K-301,1599,0,',
      'Cotton dupatta,D-101,499,in stock,',
    ].join('\n'),
  );

  it('are offered only once there is a catalog, and quote prices from its rows', async () => {
    const catalog = await h.business('Catalog Shop');
    const asha = await consented(catalog);
    await catalog.receive(textUpdate('do you have a kurta under 1500?', asha));
    expect(lastTo(catalog, asha).text).not.toContain('₹');

    await importProductCsv(h.db, catalog.tenantId, PRODUCTS);
    await catalog.receive(textUpdate('do you have a kurta under 1500?', asha));
    const text = lastTo(catalog, asha).text;
    expect(text).toContain('Blue cotton kurta');
    expect(text).toContain('₹1,299');
    expect(text).not.toContain('Silk');
  });

  it('finds near spellings and SKUs, in stock first', async () => {
    const catalog = await h.business('Catalog Shop 2');
    await importProductCsv(h.db, catalog.tenantId, PRODUCTS);
    const kurtas = await searchProducts(h.db, catalog.tenantId, { text: 'kurtha' });
    expect(kurtas.map((p) => p.name)).toEqual(['Blue cotton kurta', 'Silk kurta', 'Linen kurta']);
    expect((await searchProducts(h.db, catalog.tenantId, { text: 'd-101' }))[0]?.name).toBe(
      'Cotton dupatta',
    );
  });
});

describe('the demo seed', () => {
  it('gives the demo bots opening hours, and Demo Store a catalog — once', async () => {
    const { DEMO_BOTS, seedDemoData, withTenant } = await import('../../db/src/index.js');
    const { seedDemoSkills, getSkillSettings, listProducts } = await import('../src/index.js');
    await seedDemoData(h.db);
    await seedDemoSkills(h.db);
    await seedDemoSkills(h.db);
    const store = DEMO_BOTS[0];
    const settings = await withTenant(h.db, store.tenantId, (tx) => getSkillSettings(tx, store.id));
    expect(settings.hours?.weekly.mon).toEqual([['10:00', '19:00']]);
    expect(await listProducts(h.db, store.tenantId)).toHaveLength(6);
  });

  it("gives Demo Store the example shop's orders, never over an owner's, and Demo Academy an owner email", async () => {
    const { DEMO_BOTS, seedDemoData, withTenant } = await import('../../db/src/index.js');
    const {
      DEMO_ALERT_EMAIL,
      disconnectOrderSource,
      getSkillSettings,
      seedDemoSkills,
      setAlertEmail,
    } = await import('../src/index.js');
    const [store, , academy] = DEMO_BOTS;
    await seedDemoData(h.db);
    // From a clean slate: the test database outlives a run.
    await disconnectOrderSource(h.db, store.tenantId);
    await setAlertEmail(h.db, academy.tenantId, academy.id, null);

    // Without the worker's pepper, no orders: they couldn't be matched to anyone.
    await seedDemoSkills(h.db);
    expect(await orderSourceStatus(h.db, store.tenantId)).toBeUndefined();
    await seedDemoSkills(h.db, { pepper: h.deps.pepper });
    await seedDemoSkills(h.db, { pepper: h.deps.pepper });
    expect(await orderSourceStatus(h.db, store.tenantId)).toMatchObject({
      kind: 'csv',
      importedOrders: 5,
    });
    const academySettings = await withTenant(h.db, academy.tenantId, (tx) =>
      getSkillSettings(tx, academy.id),
    );
    expect(academySettings.alertEmail).toBe(DEMO_ALERT_EMAIL);

    // The owner imports their own orders: the seed leaves them be.
    await importOrderCsv(h.db, store.tenantId, ORDERS_CSV, { pepper: h.deps.pepper });
    await seedDemoSkills(h.db, { pepper: h.deps.pepper });
    expect(await orderSourceStatus(h.db, store.tenantId)).toMatchObject({ importedOrders: 3 });
  });
});
