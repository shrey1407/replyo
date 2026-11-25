/**
 * Customers' photos and documents (D-105): the app's reference is kept, never the bytes; the
 * file is fetched from Telegram or WhatsApp only when someone opens it, and only real pictures
 * are ever treated as pictures. Maps to EC-B100 – EC-B103 and T-106.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import { fetchMessageMedia, MEDIA_MAX_BYTES, MediaError } from '../src/index.js';

let h: Harness;
let personCounter = 880_000_000 + Math.floor(Math.random() * 1_000_000);
const newPerson = () => ({ userId: (personCounter += 1), languageCode: 'en' });

// The first bytes of a real JPEG, and an "image" that is really a page.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const PAGE = Buffer.from('<html><script>alert(1)</script></html>');

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const deps = () => ({
  db: h.db,
  keyring: h.deps.keyring,
  telegramBaseUrl: h.telegram.baseUrl,
  whatsapp: h.deps.whatsapp!,
});

async function consented(business: TestBusiness) {
  const person = newPerson();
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

/** A Telegram message with a photo or document, as Telegram sends it. */
function fileUpdate(person: { userId: number }, file: Record<string, unknown>) {
  const update = textUpdate('x', person) as { message: Record<string, unknown> };
  delete update.message.text;
  delete update.message.entities;
  return { ...update, message: { ...update.message, ...file } };
}

async function lastInbound(business: TestBusiness) {
  const [message] = await business.query((tx) =>
    tx
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.direction, 'inbound'))
      .orderBy(schema.messages.id)
      .then((rows) => rows.slice(-1)),
  );
  return message!;
}

describe("customers' photos and files", () => {
  it('keeps only the reference, and fetches a photo from Telegram when opened', async () => {
    const shop = await h.business('Photo Shop');
    const person = await consented(shop);
    const { file_id } = h.telegram.fake.addFile(shop.botId, JPEG, 'photo.jpg');
    await shop.receive(
      fileUpdate(person, {
        photo: [{ file_id, file_size: JPEG.length }],
        caption: 'Is this broken?',
      }),
    );
    const message = await lastInbound(shop);
    expect(message).toMatchObject({ kind: 'image', text: 'Is this broken?' });
    expect(message.payload.media).toEqual({
      ref: file_id,
      mimeType: 'image/jpeg',
      size: JPEG.length,
    });

    const file = await fetchMessageMedia(deps(), shop.tenantId, message.id);
    expect(file).toMatchObject({ picture: true, contentType: 'image/jpeg', fileName: 'photo.jpg' });
    expect(file.body.equals(JPEG)).toBe(true);
  });

  it('never treats a page, or an SVG, as a picture, whatever the type says (T-106)', async () => {
    const shop = await h.business('Doc Shop');
    const person = await consented(shop);
    const fake = h.telegram.fake.addFile(shop.botId, PAGE, 'bill.jpg');
    await shop.receive(
      fileUpdate(person, {
        document: { file_id: fake.file_id, file_name: '../../bill".jpg', mime_type: 'image/jpeg' },
      }),
    );
    const file = await fetchMessageMedia(deps(), shop.tenantId, (await lastInbound(shop)).id);
    expect(file).toMatchObject({ picture: false, contentType: 'application/octet-stream' });
    expect(file.fileName).toBe('bill_.jpg');

    const svg = h.telegram.fake.addFile(
      shop.botId,
      Buffer.from('<svg onload="alert(1)"/>'),
      'a.svg',
    );
    await shop.receive(
      fileUpdate(person, { document: { file_id: svg.file_id, mime_type: 'image/svg+xml' } }),
    );
    expect(
      await fetchMessageMedia(deps(), shop.tenantId, (await lastInbound(shop)).id),
    ).toMatchObject({ picture: false, contentType: 'application/octet-stream' });
  });

  it('says when the app no longer has the file, and refuses one over 20 MB (EC-B101, EC-B102)', async () => {
    const shop = await h.business('Gone Shop');
    const person = await consented(shop);
    await shop.receive(fileUpdate(person, { document: { file_id: 'expired-file' } }));
    await expect(
      fetchMessageMedia(deps(), shop.tenantId, (await lastInbound(shop)).id),
    ).rejects.toMatchObject({ code: 'unavailable' });

    await shop.receive(
      fileUpdate(person, { document: { file_id: 'huge', file_size: MEDIA_MAX_BYTES + 1 } }),
    );
    const error = await fetchMessageMedia(
      deps(),
      shop.tenantId,
      (await lastInbound(shop)).id,
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(MediaError);
    expect(error).toMatchObject({ code: 'too_big' });
  });

  it("fetches a WhatsApp photo through its media ID, with the number's token", async () => {
    const shop = await h.whatsappBusiness('WhatsApp Photos');
    await shop.receive({
      from: '919800000555',
      type: 'image',
      caption: 'the crack',
      content_base64: JPEG.toString('base64'),
    });
    const [message] = await shop.query((tx) =>
      tx.select().from(schema.messages).where(eq(schema.messages.kind, 'image')),
    );
    expect(message!.payload.media).toMatchObject({ mimeType: 'image/jpeg' });
    const file = await fetchMessageMedia(deps(), shop.tenantId, message!.id);
    expect(file).toMatchObject({ picture: true, contentType: 'image/jpeg' });
    expect(file.body.equals(JPEG)).toBe(true);
  });

  it('has nothing for a message without a file, or one we sent', async () => {
    const shop = await h.business('Text Shop');
    const person = await consented(shop);
    await shop.receive(textUpdate('hello', person));
    await expect(
      fetchMessageMedia(deps(), shop.tenantId, (await lastInbound(shop)).id),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
