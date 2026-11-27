/**
 * An account's end (Phase 6, D-108, D-109): set to be deleted, it stops answering at once and
 * can be kept for 30 days — the database itself refuses a sooner date; then it goes for good,
 * leaving nothing in any table, and nothing of any other account goes with it. Its plan is
 * cancelled at Razorpay on the way out, so nothing is charged for an account that's gone.
 * Suspended, it stops answering too. "Export everything" gives the account's data as a ZIP with
 * no secrets in it (nor web visitors' IDs), as fast as the download takes it. Maps to EC-I109 –
 * EC-I113.
 */
import { randomBytes } from 'node:crypto';
import { createPool } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { eq, sql } from 'drizzle-orm';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeBotToken } from '../../../test/fake-telegram.js';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { testUrls } from '../../../test/support.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import {
  accountAnswers,
  accountState,
  addMember,
  applySubscription,
  cancelAtCycleEnd,
  closeAccountNow,
  closeDueAccounts,
  CLOSE_AFTER_DAYS,
  createRazorpayClient,
  EXPORT_DATASETS,
  keepAccount,
  NOT_EXPORTED,
  RazorpayError,
  replyRule,
  resolveBotHandle,
  scheduleClosing,
  writeAccountExport,
  type RazorpayClient,
} from '../src/index.js';

const { blobs, bots, contacts, conversations, kbSources, messages, subscriptions, tenants } =
  schema;

let h: Harness;
// The operator role sees every account: used to prove what is (and isn't) left.
const ops = createPool(testUrls.ops, {
  applicationName: 'test-lifecycle-ops',
  max: 1,
  onError: () => {},
});
const app = createPool(testUrls.app, {
  applicationName: 'test-lifecycle',
  max: 2,
  onError: () => {},
});

beforeAll(async () => {
  h = await createHarness();
  razorpay = createRazorpayClient({
    baseUrl: `${h.telegram.root}/razorpay`,
    keyId: h.telegram.razorpay.keyId,
    keySecret: h.telegram.razorpay.keySecret,
  });
});
afterAll(async () => {
  await h.close();
  await Promise.all([ops.end(), app.end()]);
});

/** The fake Razorpay, through the real client. */
let razorpay: RazorpayClient;
/** Razorpay can't be reached: every call fails, as the real client's would. */
const unreachable = () => Promise.reject(new RazorpayError(0, 'unreachable', 'unreachable'));
const razorpayDown: RazorpayClient = {
  createPlan: unreachable,
  createSubscription: unreachable,
  fetchSubscription: unreachable,
  changePlan: unreachable,
  cancel: unreachable,
};
/** Neither Razorpay nor billing: accounts on trials or given plans only. */
const noBilling = () => ({ db: h.db, razorpay: null });

/**
 * A subscription on the fake Razorpay, recorded for the account as checkout would: unpaid,
 * paid (active), or paid and then failed for good (halted). Its plan is the fake's own; the
 * account's row says Starter.
 */
async function subscribe(business: TestBusiness, as: 'created' | 'active' | 'halted') {
  const fake = h.telegram.razorpay;
  const sub = fake.createSubscription({ plan_id: 'plan_fake', notes: {} });
  if (as !== 'created') await fake.charge(sub.id);
  if (as === 'halted') await fake.failCharge(sub.id, true);
  await business.query((tx) =>
    tx.insert(subscriptions).values({
      tenantId: business.tenantId,
      planId: 'starter',
      razorpaySubscriptionId: sub.id,
      status: sub.status,
      shortUrl: sub.short_url,
    }),
  );
  return sub.id;
}

const atRazorpay = (id: string) => h.telegram.razorpay.subscriptions.get(id);
const ourRow = async (business: TestBusiness, id: string) =>
  (
    await business.query((tx) =>
      tx.select().from(subscriptions).where(eq(subscriptions.razorpaySubscriptionId, id)),
    )
  )[0]!;

/** Moves the account's closing date to a minute ago: only the operator role may (0025). */
const makeDue = (tenantId: string) =>
  ops.query("UPDATE tenants SET closes_at = now() - interval '1 minute' WHERE id = $1", [tenantId]);

let people = 900_000;
const newPerson = () => ({ userId: (people += 1), languageCode: 'en' });

async function consented(business: TestBusiness, person = newPerson()) {
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId));
  const consent = buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!;
  await business.receive(buttonTap(consent, person));
  return person;
}

async function newUser(name = 'Owner') {
  const { rows } = await app.query<{ id: string; email: string }>(
    'INSERT INTO auth_users (name, email) VALUES ($1, $2) RETURNING id, email',
    [name, `owner-${randomBytes(5).toString('hex')}@example.com`],
  );
  return rows[0]!;
}

const handleOf = async (business: TestBusiness) =>
  (
    await business.query((tx) =>
      tx.select({ handle: bots.handle }).from(bots).where(eq(bots.id, business.replyoBotId)),
    )
  )[0]!.handle;

describe('closing (D-108)', () => {
  it("stops answering at once, keeps the first date, and answers again once it's kept", async () => {
    const shop = await h.business('Closing Shop');
    const owner = await newUser();
    const person = await consented(shop);
    const handle = await handleOf(shop);

    const before = Date.now();
    const closesAt = await scheduleClosing(noBilling(), shop.tenantId, { userId: owner.id });
    const days = (closesAt.getTime() - before) / 86_400_000;
    expect(days).toBeGreaterThan(CLOSE_AFTER_DAYS - 0.01);
    expect(days).toBeLessThan(CLOSE_AFTER_DAYS + 0.01);
    // Asking again changes nothing.
    expect(await scheduleClosing(noBilling(), shop.tenantId, { userId: owner.id })).toEqual(
      closesAt,
    );

    // The public sees a paused bot; the customer gets no answer (their message is kept).
    expect((await resolveBotHandle(app, handle))?.status).toBe('paused');
    const quiet = await shop.receive(textUpdate('Do you deliver to Pune?', person));
    expect(quiet.ai[0]).toMatchObject({ status: 'skipped', reason: 'account_paused' });

    expect(await keepAccount(h.db, shop.tenantId)).toBe(true);
    expect(await keepAccount(h.db, shop.tenantId)).toBe(false);
    expect((await resolveBotHandle(app, handle))?.status).toBe('live');
    const answered = await shop.receive(textUpdate('And to Nagpur?', person));
    expect(answered.ai[0]?.status).not.toBe('skipped');
  });

  it('a suspended account answers no one, and the team can send nothing', async () => {
    const shop = await h.business('Suspended Shop');
    const person = await consented(shop);
    await shop.query((tx) =>
      tx
        .update(tenants)
        .set({ status: 'suspended', suspendedReason: 'spam reports' })
        .where(eq(tenants.id, shop.tenantId)),
    );
    expect((await resolveBotHandle(app, await handleOf(shop)))?.status).toBe('paused');
    const quiet = await shop.receive(textUpdate('hello?', person));
    expect(quiet.ai[0]).toMatchObject({ status: 'skipped', reason: 'account_paused' });
    const rule = replyRule({
      channelType: 'telegram',
      channelStatus: 'active',
      blockedAt: null,
      lastInboundAt: new Date(),
      account: { status: 'suspended', closesAt: null },
    });
    expect(rule).toMatchObject({ allowed: false, code: 'account_paused' });
    expect(accountAnswers({ status: 'active', closesAt: new Date() })).toBe(false);
    expect(accountAnswers({ status: 'active', closesAt: null })).toBe(true);
  });
});

describe('deleting for good (D-108)', () => {
  /** Every table with a tenant_id column, and how many rows each has for the account. */
  async function rowsLeft(tenantId: string) {
    const { rows: tables } = await ops.query<{ table_name: string }>(
      `SELECT c.table_name FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'
          AND t.table_type = 'BASE TABLE'`,
    );
    const left: Record<string, number> = {};
    for (const { table_name } of tables) {
      const { rows } = await ops.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${table_name}" WHERE tenant_id = $1`,
        [tenantId],
      );
      if (rows[0]!.n > 0) left[table_name] = rows[0]!.n;
    }
    const account = await ops.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
    if (account.rows.length) left.tenants = 1;
    return left;
  }

  it('leaves nothing of the account in any table, and nothing of anyone else goes', async () => {
    const doomed = await h.business('Doomed Shop');
    const neighbour = await h.business('Neighbour Shop');
    const owner = await newUser('Dana');
    await doomed.query((tx) => addMember(tx, doomed.tenantId, owner.id, 'owner'));
    for (const shop of [doomed, neighbour]) {
      const person = await consented(shop);
      await shop.receive(textUpdate('What are your hours?', person));
    }
    // Content too: a file with its blob.
    await doomed.query(async (tx) => {
      const [blob] = await tx
        .insert(blobs)
        .values({
          tenantId: doomed.tenantId,
          sha256: randomBytes(32),
          sizeBytes: 5,
          mimeType: 'text/plain',
          content: Buffer.from('hello'),
        })
        .returning({ id: blobs.id });
      await tx.insert(kbSources).values({
        tenantId: doomed.tenantId,
        botId: doomed.replyoBotId,
        kind: 'file',
        title: 'Menu',
        blobId: blob!.id,
        fileName: 'menu.txt',
      });
    });
    const { rows: session } = await app.query<{ id: string }>(
      `INSERT INTO auth_sessions (user_id, token, expires_at, active_tenant_id)
       VALUES ($1, $2, now() + interval '1 day', $3) RETURNING id`,
      [owner.id, randomBytes(16).toString('hex'), doomed.tenantId],
    );
    expect(Object.keys(await rowsLeft(doomed.tenantId)).length).toBeGreaterThan(8);
    const neighbourBefore = await rowsLeft(neighbour.tenantId);
    const deps = { ...h.deps, pool: app };

    // Not set to be deleted, or not yet due: nothing happens, whoever asks.
    expect(await closeAccountNow(deps, doomed.tenantId)).toBeNull();
    await scheduleClosing(noBilling(), doomed.tenantId, { userId: owner.id });
    expect(await closeAccountNow(deps, doomed.tenantId)).toBeNull();
    const [row] = await ops
      .query<{ id: string }>('SELECT id FROM tenants WHERE id = $1 AND closes_at IS NOT NULL', [
        doomed.tenantId,
      ])
      .then((r) => r.rows);
    expect(row?.id).toBe(doomed.tenantId);
    // The database itself refuses an account that isn't due, even asked directly.
    const early = await app.query<{ gone: boolean }>('SELECT delete_closed_account($1) AS gone', [
      doomed.tenantId,
    ]);
    expect(early.rows[0]?.gone).toBe(false);

    await makeDue(doomed.tenantId);
    const closed = await closeAccountNow(deps, doomed.tenantId);
    expect(closed).toMatchObject({
      name: 'Doomed Shop',
      owners: [{ name: 'Dana', email: owner.email }],
    });
    expect(await rowsLeft(doomed.tenantId)).toEqual({});
    expect(await rowsLeft(neighbour.tenantId)).toEqual(neighbourBefore);
    // The session that worked in it now works nowhere (the person chooses another account).
    const { rows } = await app.query('SELECT active_tenant_id FROM auth_sessions WHERE id = $1', [
      session[0]!.id,
    ]);
    expect(rows[0]).toEqual({ active_tenant_id: null });
    // Twice is harmless.
    expect(await closeAccountNow(deps, doomed.tenantId)).toBeNull();
  });

  it('the nightly job deletes only accounts whose 30 days are up', async () => {
    const due = await h.business('Due Shop');
    const notYet = await h.business('Not Yet Shop');
    const owner = await newUser();
    await scheduleClosing(noBilling(), due.tenantId, { userId: owner.id });
    await scheduleClosing(noBilling(), notYet.tenantId, { userId: owner.id });
    await makeDue(due.tenantId);
    const closed = await closeDueAccounts({ ...h.deps, pool: app });
    expect(closed.map((c) => c.tenantId)).toContain(due.tenantId);
    expect(closed.map((c) => c.tenantId)).not.toContain(notYet.tenantId);
    expect(await rowsLeft(due.tenantId)).toEqual({});
    expect((await rowsLeft(notYet.tenantId)).tenants).toBe(1);
  });
});

describe('billing on the way out (D-108, D-110)', () => {
  it('cancels the plan at Razorpay before setting the account to close, or sets nothing', async () => {
    const shop = await h.business('Paying Closer');
    const owner = await newUser();
    const paid = await subscribe(shop, 'active');
    const unpaid = await subscribe(shop, 'created');

    // Razorpay can't be reached: the account isn't set to close, and the owner is told why.
    await expect(
      scheduleClosing({ db: h.db, razorpay: razorpayDown }, shop.tenantId, { userId: owner.id }),
    ).rejects.toMatchObject({ code: 'razorpay_failed', message: /not set to be deleted/ });
    expect((await accountState(h.db, shop.tenantId)).closesAt).toBeNull();
    expect((await ourRow(shop, paid)).cancelsAtCycleEnd).toBe(false);
    // Nor without Razorpay at all, while a subscription is open.
    await expect(
      scheduleClosing(noBilling(), shop.tenantId, { userId: owner.id }),
    ).rejects.toMatchObject({ code: 'billing_off' });

    await scheduleClosing({ db: h.db, razorpay }, shop.tenantId, { userId: owner.id });
    // The paid month runs out as the owner's own "Cancel plan" would; the unpaid page can't
    // be paid any more.
    expect(atRazorpay(paid)).toMatchObject({ status: 'active', cancel_at_cycle_end: true });
    expect(atRazorpay(unpaid)?.status).toBe('cancelled');
    expect(await ourRow(shop, paid)).toMatchObject({ status: 'active', cancelsAtCycleEnd: true });
    expect((await ourRow(shop, unpaid)).status).toBe('cancelled');

    // Keeping the account doesn't restart the plan: the owner chooses one again.
    expect(await keepAccount(h.db, shop.tenantId)).toBe(true);
    expect(atRazorpay(paid)?.cancel_at_cycle_end).toBe(true);
  });

  it('deletes only once what is left of the billing is cancelled; until then it waits', async () => {
    const shop = await h.business('Leaving Shop');
    const owner = await newUser();
    const halted = await subscribe(shop, 'halted');
    await scheduleClosing({ db: h.db, razorpay }, shop.tenantId, { userId: owner.id });
    expect(atRazorpay(halted)?.status).toBe('cancelled');
    // Opened since (it shouldn't be): still open at Razorpay when the 30 days are up.
    const open = await subscribe(shop, 'active');
    await makeDue(shop.tenantId);

    const warned: Record<string, unknown>[] = [];
    const logger = { warn: (obj: object) => void warned.push(obj as Record<string, unknown>) };
    for (const down of [razorpayDown, null]) {
      const closed = await closeDueAccounts({ ...h.deps, pool: app, logger, razorpay: down });
      expect(closed.map((c) => c.tenantId)).not.toContain(shop.tenantId);
    }
    expect((await accountState(h.db, shop.tenantId)).closesAt).not.toBeNull();
    expect(warned.filter((w) => w.tenant_id === shop.tenantId)).toHaveLength(2);
    expect(atRazorpay(open)?.status).toBe('active');

    // The next night Razorpay answers: cancelled now (nothing left to run to), then deleted.
    const closed = await closeDueAccounts({ ...h.deps, pool: app, logger, razorpay });
    expect(closed.map((c) => c.tenantId)).toContain(shop.tenantId);
    expect(atRazorpay(open)?.status).toBe('cancelled');
    const left = await ops.query('SELECT 1 FROM tenants WHERE id = $1', [shop.tenantId]);
    expect(left.rows).toEqual([]);
  });
});

describe('the database keeps the 30 days (0025)', () => {
  it('lets the app set no sooner closing date, only clear it; operators are not held', async () => {
    const shop = await h.business('Hasty Shop');
    const setClosing = (closesAt: Date | null) =>
      shop.query((tx) => tx.update(tenants).set({ closesAt }).where(eq(tenants.id, shop.tenantId)));
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
    const refused = { cause: { code: '23514' } }; // check_violation

    await expect(setClosing(new Date(Date.now() - 60_000))).rejects.toMatchObject(refused);
    await expect(setClosing(inDays(1))).rejects.toMatchObject(refused);
    await setClosing(inDays(CLOSE_AFTER_DAYS));
    // A date already set can't be brought forward either.
    await expect(setClosing(inDays(2))).rejects.toMatchObject(refused);
    const early = await app.query<{ gone: boolean }>('SELECT delete_closed_account($1) AS gone', [
      shop.tenantId,
    ]);
    expect(early.rows[0]?.gone).toBe(false);
    // Keeping the account is always allowed; so is a later date.
    await setClosing(null);
    await setClosing(inDays(CLOSE_AFTER_DAYS + 5));
    // Replyo's operators (and the tests) are not held to it.
    await makeDue(shop.tenantId);
    expect((await accountState(h.db, shop.tenantId)).closesAt!.getTime()).toBeLessThan(Date.now());
  });
});

describe('export everything (D-108)', () => {
  it('is a ZIP of the account, with its files and without its secrets', async () => {
    const shop = await h.business('Export Shop');
    const person = await consented(shop);
    await shop.receive(textUpdate('Is the blue kurta in stock?', person));
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(64)]);
    await shop.query(async (tx) => {
      const [blob] = await tx
        .insert(blobs)
        .values({
          tenantId: shop.tenantId,
          sha256: randomBytes(32),
          sizeBytes: pdf.length,
          mimeType: 'application/pdf',
          content: pdf,
        })
        .returning({ id: blobs.id });
      await tx.insert(kbSources).values({
        tenantId: shop.tenantId,
        botId: shop.replyoBotId,
        kind: 'file',
        title: 'Price list',
        blobId: blob!.id,
        fileName: '../Price list.pdf',
      });
    });

    const chunks: Uint8Array[] = [];
    const summary = await writeAccountExport(h.db, shop.tenantId, (c) => {
      chunks.push(c);
    });
    const files = unzipSync(Buffer.concat(chunks));
    const names = Object.keys(files);
    expect(names).toEqual(
      expect.arrayContaining([
        'README.txt',
        'account.json',
        'bots.jsonl',
        'chats/messages.jsonl',
        'chats/contacts.jsonl',
        'audit-log.jsonl',
      ]),
    );
    expect(summary.files).toBe(names.length);

    const account = JSON.parse(strFromU8(files['account.json']!)) as { account: { name: string } };
    expect(account.account.name).toBe('Export Shop');
    const messages = strFromU8(files['chats/messages.jsonl']!)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { text: string | null; created_at: string });
    expect(messages.map((m) => m.text)).toContain('Is the blue kurta in stock?');
    expect(messages[0]!.created_at).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/);
    // Uploaded files as they were, with a name that can't climb out of its folder.
    const file = names.find((n) => n.startsWith('knowledge/files/'))!;
    expect(file).toMatch(/^knowledge\/files\/[0-9a-f-]{36}-Price list\.pdf$/);
    expect(Buffer.from(files[file]!).equals(pdf)).toBe(true);

    // No secrets: not the bot's token, not its encrypted copy, not any hash column.
    const everything = names.map((n) => strFromU8(files[n]!, true)).join('\n');
    expect(everything).not.toContain(fakeBotToken(shop.botId));
    expect(everything).not.toMatch(
      /token_ciphertext|secret_hash|key_hash|phone_hash|identity_hash/,
    );
  });

  it("leaves web visitors' IDs out: each is the key to that person's chat", async () => {
    const shop = await h.business('Web Visitor Shop');
    const telegramPerson = await consented(shop);
    const visitorId = randomBytes(18).toString('base64url');
    // A web visitor's chat as the web chat keeps it: `visitor:<id>` in three places.
    await shop.query(async (tx) => {
      const [contact] = await tx
        .insert(contacts)
        .values({
          tenantId: shop.tenantId,
          channelId: shop.channelId,
          externalId: `visitor:${visitorId}`,
        })
        .returning();
      const [conversation] = await tx
        .insert(conversations)
        .values({
          tenantId: shop.tenantId,
          channelId: shop.channelId,
          botId: shop.replyoBotId,
          contactId: contact!.id,
          externalChatId: contact!.externalId,
        })
        .returning();
      await tx.insert(messages).values({
        tenantId: shop.tenantId,
        conversationId: conversation!.id,
        channelId: shop.channelId,
        direction: 'inbound',
        author: 'customer',
        text: 'Hello from the website',
        providerMessageId: `visitor:${visitorId}:msg-1`,
        status: 'received',
      });
    });

    const chunks: Uint8Array[] = [];
    await writeAccountExport(h.db, shop.tenantId, (c) => {
      chunks.push(c);
    });
    const files = unzipSync(Buffer.concat(chunks));
    const everything = Object.values(files)
      .map((f) => strFromU8(f, true))
      .join('\n');
    expect(everything).not.toContain(visitorId);
    expect(everything).toContain('Hello from the website');
    // Other apps' IDs are not secrets: a Telegram person's ID leaves as it is.
    const people = strFromU8(files['chats/contacts.jsonl']!)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { external_id: string | null });
    expect(people.map((p) => p.external_id).sort()).toEqual(
      [String(telegramPerson.userId), null].sort(),
    );
  });

  it('waits for a slow download, and stops once the browser goes away', async () => {
    const shop = await h.business('Slow Download Shop');
    await consented(shop);
    // Each chunk is written before the next is made: never more than one in flight.
    let inFlight = 0;
    let most = 0;
    const chunks: Uint8Array[] = [];
    await writeAccountExport(h.db, shop.tenantId, async (c) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      chunks.push(c);
      inFlight -= 1;
    });
    expect(most).toBe(1);
    expect(strFromU8(unzipSync(Buffer.concat(chunks))['README.txt']!)).toMatch(/^Everything/);

    // The browser leaves after the first chunk: nothing more is read or written.
    const gone = new AbortController();
    let written = 0;
    await expect(
      writeAccountExport(
        h.db,
        shop.tenantId,
        () => {
          written += 1;
          gone.abort();
        },
        new Date(),
        gone.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(written).toBe(1);
  });

  it('says, for every column of every exported table, whether it leaves and why not', async () => {
    const { rows } = await ops.query<{ table_name: string; column_name: string }>(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'`,
    );
    const columnsOf = (table: string) =>
      rows
        .filter((r) => r.table_name === table)
        .map((r) => r.column_name)
        .sort();
    for (const dataset of EXPORT_DATASETS) {
      expect([...dataset.columns, ...Object.keys(dataset.skipped)].sort(), dataset.table).toEqual(
        columnsOf(dataset.table),
      );
    }
    // And every table of an account is exported, or listed with the reason it isn't.
    const accountTables = [
      ...new Set(rows.filter((r) => r.column_name === 'tenant_id').map((r) => r.table_name)),
      'tenants',
    ].sort();
    const decided = [...EXPORT_DATASETS.map((d) => d.table), ...Object.keys(NOT_EXPORTED)].sort();
    expect(decided).toEqual(accountTables);
  });

  it("reads inside the account's own scope: an unknown account exports no rows", async () => {
    const empty = uuidv7();
    const chunks: Uint8Array[] = [];
    await expect(
      writeAccountExport(h.db, empty, (c) => {
        chunks.push(c);
      }),
    ).resolves.toMatchObject({ rows: 0 });
  });
});

describe('the plan (D-111)', () => {
  it('drops an answer from Razorpay asked for before the one already recorded', async () => {
    const shop = await h.business('Crossed Answers Shop');
    const id = await subscribe(shop, 'active');
    const later = new Date();
    const earlier = new Date(later.getTime() - 5_000);
    const answer = atRazorpay(id)!;
    await applySubscription(h.db, shop.tenantId, { ...answer, status: 'active' }, later);
    // Asked for first, arrived last: older news.
    await applySubscription(h.db, shop.tenantId, { ...answer, status: 'pending' }, earlier);
    expect((await ourRow(shop, id)).status).toBe('active');
    const [account] = await shop.query((tx) =>
      tx.select({ billingState: tenants.billingState }).from(tenants),
    );
    expect(account?.billingState).toBe('active');
  });

  it('marks a plan as cancelling only once Razorpay has agreed', async () => {
    const shop = await h.business('Second Thoughts Shop');
    const id = await subscribe(shop, 'active');
    const deps = { db: h.db, pool: app };
    await expect(
      cancelAtCycleEnd({ ...deps, razorpay: razorpayDown }, shop.tenantId),
    ).rejects.toBeInstanceOf(RazorpayError);
    expect((await ourRow(shop, id)).cancelsAtCycleEnd).toBe(false);
    await cancelAtCycleEnd({ ...deps, razorpay }, shop.tenantId);
    expect((await ourRow(shop, id)).cancelsAtCycleEnd).toBe(true);
  });

  it("a trial that ran out, or a month's AI replies used up, and the bot is quiet", async () => {
    // No person behind it: it stays quiet (a bot with one hands the chat to the inbox instead).
    const shop = await h.business('Quota Shop', { template: 'qa' });
    const person = await consented(shop);
    await shop.query((tx) =>
      tx
        .update(tenants)
        .set({ billingState: 'trialing', trialEndsAt: new Date(Date.now() - 60_000) })
        .where(eq(tenants.id, shop.tenantId)),
    );
    const ended = await shop.receive(textUpdate('Still there?', person));
    expect(ended.ai[0]).toMatchObject({ status: 'skipped', reason: 'plan_limit' });

    // A fresh trial, with this month's 500 AI replies already used.
    await shop.query(async (tx) => {
      await tx
        .update(tenants)
        .set({ trialEndsAt: new Date(Date.now() + 86_400_000) })
        .where(eq(tenants.id, shop.tenantId));
      await tx.execute(sql`
        INSERT INTO llm_runs (tenant_id, purpose, provider, model, latency_ms, outcome)
        SELECT ${shop.tenantId}::uuid, 'reply', 'mock', 'mock', 1, 'replied'
          FROM generate_series(1, 500)`);
    });
    const spent = await shop.receive(textUpdate('Hello again?', person));
    expect(spent.ai[0]).toMatchObject({ status: 'skipped', reason: 'plan_limit' });
  });
});
