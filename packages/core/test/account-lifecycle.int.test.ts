/**
 * An account's end (Phase 6, D-108, D-109): set to be deleted, it stops answering at once and
 * can be kept for 30 days; then it goes for good, leaving nothing in any table, and nothing of
 * any other account goes with it. Suspended, it stops answering too. "Export everything" gives
 * the account's data as a ZIP with no secrets in it. Maps to EC-I109 – EC-I113.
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
  addMember,
  closeAccountNow,
  closeDueAccounts,
  CLOSE_AFTER_DAYS,
  EXPORT_DATASETS,
  keepAccount,
  NOT_EXPORTED,
  replyRule,
  resolveBotHandle,
  scheduleClosing,
  writeAccountExport,
} from '../src/index.js';

const { blobs, bots, kbSources, tenants } = schema;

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
});
afterAll(async () => {
  await h.close();
  await Promise.all([ops.end(), app.end()]);
});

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
    const closesAt = await scheduleClosing(h.db, shop.tenantId, { userId: owner.id });
    const days = (closesAt.getTime() - before) / 86_400_000;
    expect(days).toBeGreaterThan(CLOSE_AFTER_DAYS - 0.01);
    expect(days).toBeLessThan(CLOSE_AFTER_DAYS + 0.01);
    // Asking again changes nothing.
    expect(await scheduleClosing(h.db, shop.tenantId, { userId: owner.id })).toEqual(closesAt);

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
    await scheduleClosing(h.db, doomed.tenantId, { userId: owner.id });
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

    await ops.query("UPDATE tenants SET closes_at = now() - interval '1 minute' WHERE id = $1", [
      doomed.tenantId,
    ]);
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
    const longAgo = new Date(Date.now() - (CLOSE_AFTER_DAYS + 1) * 86_400_000);
    await scheduleClosing(h.db, due.tenantId, { userId: owner.id, now: longAgo });
    await scheduleClosing(h.db, notYet.tenantId, { userId: owner.id });
    const closed = await closeDueAccounts({ ...h.deps, pool: app });
    expect(closed.map((c) => c.tenantId)).toContain(due.tenantId);
    expect(closed.map((c) => c.tenantId)).not.toContain(notYet.tenantId);
    expect(await rowsLeft(due.tenantId)).toEqual({});
    expect((await rowsLeft(notYet.tenantId)).tenants).toBe(1);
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
    const summary = await writeAccountExport(h.db, shop.tenantId, (c) => chunks.push(c));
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
    await expect(writeAccountExport(h.db, empty, (c) => chunks.push(c))).resolves.toMatchObject({
      rows: 0,
    });
  });
});

describe('the plan (D-111)', () => {
  it("a trial that ran out, or a month's AI replies used up, and the bot is quiet", async () => {
    const shop = await h.business('Quota Shop');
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
