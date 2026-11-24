/**
 * "Delete my data" across what the three parallel tracks built (docs/TRACKS.md, contract 5):
 * the erasure job (Phase 4) also finds a web visitor's raw messages (Phase 3) and the orders a
 * business imported for the person (Phase 5), which link to no contact. Maps to EC-J04 and
 * SECURITY.md §7.3.
 */
import { uuidv7 } from '@replyo/shared';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { emailHash, phoneHash, processErasure, requestErasureIn, webChat } from '../src/index.js';

const PEPPER = 'test-pepper-0123456789-0123456789-abc';
const { contacts, importedOrders, webhookEvents } = schema;

let h: Harness;
let shop: TestBusiness;

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Erasure Across Tracks');
});
afterAll(async () => {
  await h.close();
});

/** A contact on the bot's web chat, as the chat API makes them. */
async function webContact(fields: Partial<typeof contacts.$inferInsert> = {}) {
  return shop.query(async (tx) => {
    const channel = await webChat.ensureWebChannel(tx, shop.tenantId, shop.replyoBotId);
    const [contact] = await tx
      .insert(contacts)
      .values({
        tenantId: shop.tenantId,
        channelId: channel.id,
        externalId: `visitor:${uuidv7().replace(/-/g, '')}`,
        ...fields,
      })
      .returning();
    return contact!;
  });
}

/** A raw web message in the inbox, already processed, in the web chat's payload shape. */
async function webEvent(contact: typeof contacts.$inferSelect) {
  return shop.query(async (tx) => {
    const [event] = await tx
      .insert(webhookEvents)
      .values({
        tenantId: shop.tenantId,
        channelId: contact.channelId,
        dedupKey: `test:${uuidv7()}`,
        status: 'processed',
        payload: {
          v: 1,
          type: 'message',
          clientMessageId: uuidv7(),
          sender: { externalId: contact.externalId },
          text: 'my address is 12 MG Road',
          sentAt: new Date().toISOString(),
        },
      })
      .returning({ id: webhookEvents.id });
    return event!.id;
  });
}

async function erase(contact: typeof contacts.$inferSelect, options: { pepper?: string } = {}) {
  const { requestId } = await shop.query((tx) =>
    requestErasureIn(tx, {
      tenantId: shop.tenantId,
      contact,
      channelType: 'web',
      pepper: PEPPER,
      source: 'dashboard',
    }),
  );
  return processErasure(h.db, { tenantId: shop.tenantId, requestId }, options);
}

describe('deleting a person across the tracks', () => {
  it("takes a web visitor's raw messages and leaves another visitor's", async () => {
    const visitor = await webContact();
    const other = await webContact();
    const theirs = await webEvent(visitor);
    const someoneElses = await webEvent(other);

    const result = await erase(visitor);
    expect(result.status).toBe('done');
    expect(result.counts).toMatchObject({ contacts: 1, events: 1 });
    const left = await shop.query((tx) =>
      tx
        .select({ id: webhookEvents.id })
        .from(webhookEvents)
        .where(inArray(webhookEvents.id, [theirs, someoneElses])),
    );
    expect(left.map((e) => e.id)).toEqual([someoneElses]);
  });

  it("takes the orders imported for the person's verified phone and email, and no one else's", async () => {
    const now = new Date();
    const customer = await webContact({
      externalId: `user:${uuidv7()}`,
      phoneE164: '+919800000101',
      phoneVerifiedAt: now,
      email: 'asha@example.in',
      emailVerifiedAt: now,
    });
    const order = (number: string, hashes: { phone?: string; email?: string }) => ({
      tenantId: shop.tenantId,
      displayNumber: number,
      orderKey: number.replace('#', ''),
      status: 'shipped',
      ...(hashes.phone ? { phoneHash: phoneHash(PEPPER, hashes.phone) } : {}),
      ...(hashes.email ? { emailHash: emailHash(PEPPER, hashes.email) } : {}),
    });
    const rows = await shop.query((tx) =>
      tx
        .insert(importedOrders)
        .values([
          order('#A1', { phone: '+919800000101' }),
          order('#A2', { email: 'asha@example.in' }),
          order('#B1', { phone: '+919800000202', email: 'ravi@example.in' }),
        ])
        .returning({ id: importedOrders.id, number: importedOrders.displayNumber }),
    );

    const result = await erase(customer, { pepper: PEPPER });
    expect(result.counts).toMatchObject({ contacts: 1, orders: 2 });
    const left = await shop.query((tx) =>
      tx
        .select({ number: importedOrders.displayNumber })
        .from(importedOrders)
        .where(
          inArray(
            importedOrders.id,
            rows.map((r) => r.id),
          ),
        ),
    );
    expect(left.map((o) => o.number)).toEqual(['#B1']);
  });

  it('never matches orders by details no channel vouched for', async () => {
    const typed = await webContact({ phoneE164: '+919800000303' }); // no phone_verified_at
    const [row] = await shop.query((tx) =>
      tx
        .insert(importedOrders)
        .values({
          tenantId: shop.tenantId,
          displayNumber: '#C1',
          orderKey: 'C1',
          status: 'placed',
          phoneHash: phoneHash(PEPPER, '+919800000303'),
        })
        .returning({ id: importedOrders.id }),
    );

    const result = await erase(typed, { pepper: PEPPER });
    expect(result.counts).toMatchObject({ contacts: 1, orders: 0 });
    const kept = await shop.query((tx) =>
      tx.select().from(importedOrders).where(eq(importedOrders.id, row!.id)),
    );
    expect(kept).toHaveLength(1);
  });
});
