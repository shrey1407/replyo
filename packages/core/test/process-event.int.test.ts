/**
 * What happens to each kind of Telegram event (ARCHITECTURE §18.5, §18.8):
 * consent first (D-037), compliance by code (D-016), groups and bots ignored, and every
 * business sealed off from the others.
 */
import { identityHash } from '@replyo/crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { texts } from '../src/index.js';
import {
  addedToGroupUpdate,
  blockUpdate,
  buttonsOf,
  buttonTap,
  textUpdate,
} from '../../../test/telegram-updates.js';

let h: Harness;
let shop: TestBusiness;
let personCounter = 700_000_000;
const newPerson = (languageCode = 'en') => ({ userId: (personCounter += 1), languageCode });

beforeAll(async () => {
  h = await createHarness();
  shop = await h.business('Shah & Sons <Delhi>');
});
afterAll(() => h.close());

/** Taps "Agree & continue" on the last notice this person got. */
async function agree(business: TestBusiness, person: { userId: number }) {
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId) && buttonsOf(s).length > 0);
  const consentButton = buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!;
  return business.receive(buttonTap(consentButton, person));
}

const contactOf = async (business: TestBusiness, person: { userId: number }) =>
  (
    await business.query((tx) =>
      tx
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.externalId, String(person.userId))),
    )
  )[0];

describe('first contact and consent (D-037)', () => {
  it('/start sends the notice with Agree and Talk-to-a-person buttons, escaping the business name', async () => {
    const asha = newPerson();
    const before = shop.sent().length;
    await shop.receive(textUpdate('/start diwali_ad', asha));

    const [notice] = shop.sent().slice(before);
    expect(notice?.text).toContain('Shah &amp; Sons &lt;Delhi&gt;'); // EC-N27
    expect(notice?.text).toContain('https://replyo.example/privacy');
    expect(buttonsOf(notice)).toEqual([
      expect.stringMatching(/^v1:consent:[A-Za-z0-9_-]{22}$/),
      expect.stringMatching(/^v1:handoff:[A-Za-z0-9_-]{22}$/),
    ]);
    const [conversation] = await shop.query((tx) => tx.select().from(schema.conversations));
    expect(conversation?.source).toBe('diwali_ad'); // EC-N13
  });

  it('saves messages sent before Agree but never answers them, and repeats the notice at most daily (EC-N12)', async () => {
    const ravi = newPerson();
    await shop.receive(textUpdate('/start', ravi));
    const before = shop.sent().length;
    await shop.receive(textUpdate('is the blue kurta in stock?', ravi));
    expect(shop.sent().length).toBe(before);
    const stored = await shop.query((tx) =>
      tx
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.text, 'is the blue kurta in stock?')),
    );
    expect(stored).toHaveLength(1);
  });

  it('records consent on Agree, acknowledges the tap, and replies from then on', async () => {
    const meera = newPerson();
    await shop.receive(textUpdate('/start', meera));
    await agree(shop, meera);

    const contact = await contactOf(shop, meera);
    expect(contact?.aiConsentAt).toBeInstanceOf(Date);
    expect(contact?.consentNoticeVersion).toBe(1);
    expect(h.telegram.fake.calls(shop.botId, 'answerCallbackQuery').length).toBeGreaterThan(0);

    const before = shop.sent().length;
    await shop.receive(textUpdate('hello', meera));
    expect(
      shop
        .sent()
        .slice(before)
        .map((s) => s.text),
    ).toEqual([expect.stringContaining('(mock AI)')]);
  });

  it('refuses forged, replayed or someone else’s buttons (EC-N34)', async () => {
    const kiran = newPerson();
    const mallory = newPerson();
    await shop.receive(textUpdate('/start', kiran));
    const notice = shop.sent().findLast((s) => String(s.params.chat_id) === String(kiran.userId));
    const consent = buttonsOf(notice)[0]!;

    await shop.receive(buttonTap('v1:consent:AAAAAAAAAAAAAAAAAAAAAA', kiran)); // forged
    await shop.receive(buttonTap(consent, mallory)); // not her button
    expect((await contactOf(shop, kiran))?.aiConsentAt).toBeNull();

    await shop.receive(buttonTap(consent, kiran)); // genuine
    await shop.receive(buttonTap(consent, kiran)); // replayed
    const toasts = h.telegram.fake
      .calls(shop.botId, 'answerCallbackQuery')
      .map((c) => c.params.text);
    expect(toasts.filter((t) => t === 'This button has expired.').length).toBeGreaterThanOrEqual(3);
  });

  it('greets in Hindi when the app is set to Hindi', async () => {
    const priya = newPerson('hi');
    const before = shop.sent().length;
    await shop.receive(textUpdate('/start', priya));
    expect(shop.sent()[before]?.text).toContain('नमस्ते');
  });
});

describe('compliance commands and keywords (D-016)', () => {
  it('/stop opts out, confirms, keeps a keyed hash, and silences automated replies', async () => {
    const dev = newPerson();
    await shop.receive(textUpdate('/start', dev));
    await agree(shop, dev);
    await shop.receive(textUpdate('/stop', dev));

    expect(shop.sent().at(-1)?.text).toContain('any more');
    const contact = await contactOf(shop, dev);
    expect(contact?.optedOutAt).toBeInstanceOf(Date);
    expect(contact?.aiConsentAt).toBeNull();
    const [optOut] = await shop.query((tx) =>
      tx
        .select()
        .from(schema.optOuts)
        .where(
          eq(
            schema.optOuts.identityHash,
            identityHash(h.deps.pepper, 'telegram', String(dev.userId)),
          ),
        ),
    );
    expect(optOut).toBeDefined();

    const before = shop.sent().length;
    await shop.receive(textUpdate('hello?', dev));
    expect(shop.sent().length).toBe(before);
  });

  it('/start after /stop turns replies back on, but asks for consent again', async () => {
    const neha = newPerson();
    await shop.receive(textUpdate('/start', neha));
    await agree(shop, neha);
    await shop.receive(textUpdate('/stop', neha));
    const before = shop.sent().length;
    await shop.receive(textUpdate('/start', neha));
    expect(buttonsOf(shop.sent()[before])).toHaveLength(2);
    expect((await contactOf(shop, neha))?.optedOutAt).toBeNull();
  });

  it('treats a whole-message "STOP!" as an opt-out, but not "my tracking stopped working" (EC-J02)', async () => {
    const om = newPerson();
    await shop.receive(textUpdate('/start', om));
    await agree(shop, om);
    await shop.receive(textUpdate('my tracking stopped working', om));
    expect((await contactOf(shop, om))?.optedOutAt).toBeNull();
    await shop.receive(textUpdate('STOP!', om));
    expect((await contactOf(shop, om))?.optedOutAt).toBeInstanceOf(Date);
  });

  it('/human hands the chat to a person, and the bot stops replying there', async () => {
    const sai = newPerson();
    await shop.receive(textUpdate('/start', sai));
    await agree(shop, sai);
    await shop.receive(textUpdate('/human', sai));
    expect(shop.sent().at(-1)?.text).toContain('will reply here');
    const before = shop.sent().length;
    await shop.receive(textUpdate('anyone?', sai));
    expect(shop.sent().length).toBe(before);
  });
});

describe('the edges of Telegram (ARCHITECTURE §18.5)', () => {
  it('processes a duplicate update once (EC-N01)', async () => {
    const tara = newPerson();
    await shop.receive(textUpdate('/start', tara));
    await agree(shop, tara);
    const update = { ...textUpdate('just once please', tara), update_id: 424_242 };
    const before = shop.sent().length;
    await shop.receive(update);
    const second = await shop.receive(update);
    expect(second.status).toBe('already_done');
    expect(shop.sent().length).toBe(before + 1);
  });

  it('marks a customer who blocks the bot and cancels what was waiting for them (EC-N15)', async () => {
    const zoya = newPerson();
    await shop.receive(textUpdate('/start', zoya));
    await agree(shop, zoya);
    const queued = await shop.receive(textUpdate('order status?', zoya), { deliver: false });
    await shop.receive(blockUpdate('kicked', zoya));

    expect((await contactOf(shop, zoya))?.blockedAt).toBeInstanceOf(Date);
    const [reply] = await shop.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.id, queued.ai[0]!.sends[0]!)),
    );
    expect(reply).toMatchObject({ status: 'cancelled', errorCode: 'blocked' });

    await shop.receive(blockUpdate('member', zoya));
    expect((await contactOf(shop, zoya))?.blockedAt).toBeNull(); // EC-N16
  });

  it('leaves a group it was added to, without creating any customer (EC-N17)', async () => {
    const before = await shop.query((tx) => tx.select().from(schema.contacts));
    await shop.receive(addedToGroupUpdate(-100_555));
    expect(h.telegram.fake.calls(shop.botId, 'leaveChat').at(-1)?.params.chat_id).toBe('-100555');
    expect(await shop.query((tx) => tx.select().from(schema.contacts))).toHaveLength(before.length);
  });

  it('ignores messages from other bots, which could loop with ours (EC-N18)', async () => {
    const bot = { userId: (personCounter += 1), isBot: true };
    const result = await shop.receive(textUpdate('hello fellow bot', bot));
    expect(result).toEqual({ status: 'ignored', sends: [], aiTurns: [], ai: [] });
  });
});

describe('photos (D-028)', () => {
  it('asks once for an album, not once per photo (EC-N21)', async () => {
    const asha = newPerson();
    await shop.receive(textUpdate('/start', asha));
    await agree(shop, asha);
    const album = (n: number) => {
      const { message } = textUpdate('', asha) as { message: Record<string, unknown> };
      delete message.text;
      return {
        message: {
          ...message,
          media_group_id: `album-${asha.userId}`,
          photo: [{ file_id: `photo-${n}` }],
        },
      };
    };
    const before = shop.sent().length;
    // Albums arrive as one update per photo, processed side by side.
    await Promise.all([1, 2, 3].map((n) => shop.receive(album(n))));
    const fallbacks = shop
      .sent()
      .slice(before)
      .filter((s) => s.text === texts.mediaFallback('en', 'Shah & Sons <Delhi>'));
    expect(fallbacks).toHaveLength(1);
  });
});

describe('isolation between businesses', () => {
  it("never lets one business see another's customers or messages", async () => {
    const clinic = await h.business('Demo Clinic');
    const same = newPerson();
    await shop.receive(textUpdate('/start', same));
    await clinic.receive(textUpdate('/start', same));

    const shopContacts = await shop.query((tx) => tx.select().from(schema.contacts));
    const clinicContacts = await clinic.query((tx) => tx.select().from(schema.contacts));
    expect(clinicContacts).toHaveLength(1);
    expect(clinicContacts.every((c) => c.tenantId === clinic.tenantId)).toBe(true);
    expect(shopContacts.every((c) => c.tenantId === shop.tenantId)).toBe(true);
    // The same Telegram user is two separate customers, one per business (EC-I14).
    expect(clinicContacts[0]!.id).not.toBe(
      shopContacts.find((c) => c.externalId === String(same.userId))!.id,
    );
  });
});
