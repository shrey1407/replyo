/**
 * Orders and products without a database (Phase 5, milestone 2): phone and email shapes,
 * spreadsheets from real shops (EC-E12), order numbers in many formats (EC-F01), statuses in
 * friendly words (EC-F08), the identity match (D-015), and request signing (D-085).
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  belongsTo,
  CsvError,
  decodeSpreadsheet,
  emailHash,
  formatRupees,
  isCallablePhone,
  normalizeEmail,
  normalizePhone,
  orderNumberKeys,
  orderView,
  parseOrderCsv,
  parsePricePaise,
  parseProductCsv,
  parseSheetDate,
  phoneHash,
  sameOrderNumber,
  signOrderRequest,
  stateFromText,
  type OrderRecord,
} from '../src/index.js';

const PEPPER = 'unit-test-pepper-0123456789-0123456789';
const csv = (text: string) => Buffer.from(text, 'utf8');

describe('phone numbers and emails', () => {
  it.each([
    ['98765 43210', '+919876543210'],
    ['+91-98765-43210', '+919876543210'],
    ['09876543210', '+919876543210'],
    ['919876543210', '+919876543210'], // as Telegram sends a shared contact
    ['+1 (415) 555-2671', '+14155552671'],
    ['0044 20 7946 0958', '+442079460958'],
    ['12345', undefined],
    ['call me', undefined],
    ['5876543210', undefined], // not an Indian mobile, and no country code
  ])('%s → %s', (raw, e164) => {
    expect(normalizePhone(raw)).toBe(e164);
  });

  it('knows a number we could call back', () => {
    expect(isCallablePhone('+919876543210')).toBe(true);
    expect(isCallablePhone('+91123')).toBe(false);
    expect(isCallablePhone('+14155552671')).toBe(true);
  });

  it('lower-cases emails and refuses what isn’t one', () => {
    expect(normalizeEmail(' Asha.R@Example.IN ')).toBe('asha.r@example.in');
    expect(normalizeEmail('asha@localhost')).toBeUndefined();
    expect(normalizeEmail('not an email')).toBeUndefined();
    expect(normalizeEmail('<script>@x.com')).toBeUndefined();
  });
});

describe('spreadsheets from real shops (EC-E12)', () => {
  it('reads UTF-16 (Excel’s "Unicode text") and old Windows-1252 exports', () => {
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Name\tPrice\nKurta\t₹999', 'utf16le'),
    ]);
    expect(decodeSpreadsheet(utf16)).toBe('Name\tPrice\nKurta\t₹999');
    expect(decodeSpreadsheet(Buffer.from([0x43, 0x61, 0x66, 0xe9]))).toBe('Café');
  });

  it.each([
    ['₹1,299.00', 129_900],
    ['Rs. 1299', 129_900],
    ['1,49,999.5', 14_999_950],
    ['INR 99.99', 9_999],
    ['free', undefined],
    ['-5', undefined],
  ])('reads the price %s as %s paise', (text, paise) => {
    expect(parsePricePaise(text)).toBe(paise);
  });

  it('writes rupees the Indian way', () => {
    expect(formatRupees(129_900)).toBe('₹1,299');
    expect(formatRupees(14_999_950)).toBe('₹1,49,999.50');
  });

  it('reads Indian and Shopify dates', () => {
    expect(parseSheetDate('28/11/2026')?.toISOString()).toBe('2026-11-28T00:00:00.000Z');
    expect(parseSheetDate('2026-11-20 14:03:11 +0530')?.toISOString()).toBe(
      '2026-11-20T08:33:11.000Z',
    );
    expect(parseSheetDate('someday')).toBeUndefined();
  });
});

describe('orders', () => {
  it.each([
    ['#1042', '1042', '1042'],
    ['1042', '1042', '1042'],
    ['order no 1042', '1042', '1042'],
    ['Order #1042', '1042', '1042'],
    ['ORD-1042', 'ORD1042', '1042'],
  ])('reads the order number %s (EC-F01)', (typed, key, digits) => {
    expect(orderNumberKeys(typed)).toMatchObject({ key, digits });
  });

  it('only takes the order asked for: "1042" is "#1042", but "A-1042" isn’t "B-1042"', () => {
    const asked = (typed: string) => orderNumberKeys(typed)!;
    expect(sameOrderNumber('#1042', asked('1042'))).toBe(true);
    expect(sameOrderNumber('ORD-1042', asked('1042'))).toBe(true);
    expect(sameOrderNumber('#1042', asked('ORD-1042'))).toBe(true);
    expect(sameOrderNumber('B-1042', asked('A-1042'))).toBe(false);
    expect(sameOrderNumber('#10420', asked('1042'))).toBe(false);
  });

  it.each([
    ['COD pending', 'placed', 'cash_on_delivery'],
    ['Partially fulfilled', 'partly_shipped', 'unknown'],
    ['Shipped', 'shipped', 'unknown'],
    ['unfulfilled, paid', 'placed', 'paid'],
    ['Out for delivery', 'out_for_delivery', 'unknown'],
    ['Cancelled', 'cancelled', 'unknown'],
    ['Refunded', 'refunded', 'refunded'],
    ['Partially refunded', 'unknown', 'partly_refunded'],
    ['Delivered', 'delivered', 'unknown'],
  ])('reads the status "%s" (EC-F08)', (raw, state, payment) => {
    expect(stateFromText(raw)).toEqual({ state, payment });
  });

  const order = (owner: OrderRecord['owner']): OrderRecord => ({
    number: '#1042',
    state: 'shipped',
    payment: 'cash_on_delivery',
    owner,
    items: [{ name: 'Blue cotton kurta', quantity: 2 }],
    trackingUrl: 'https://track.example/AWB1',
  });

  it('matches only the verified customer, by phone, email, hash or user ID', () => {
    const asha = { phoneE164: '+919876543210' };
    expect(belongsTo(order({ phones: ['98765 43210'] }), asha, PEPPER)).toBe(true);
    expect(belongsTo(order({ phones: ['+919811111111'] }), asha, PEPPER)).toBe(false);
    expect(
      belongsTo(order({ phoneHashes: [phoneHash(PEPPER, '+919876543210')] }), asha, PEPPER),
    ).toBe(true);
    expect(
      belongsTo(order({ emailHashes: [emailHash(PEPPER, 'a@x.in')] }), { email: 'a@x.in' }, PEPPER),
    ).toBe(true);
    expect(belongsTo(order({ customerIds: ['u-7'] }), { userId: 'u-7' }, PEPPER)).toBe(true);
    expect(belongsTo(order({ customerIds: ['u-7'] }), { userId: 'u-8' }, PEPPER)).toBe(false);
    // Nothing verified: nothing matches.
    expect(belongsTo(order({ phones: ['+919876543210'] }), {}, PEPPER)).toBe(false);
  });

  it('shows the AI only the order, never who it belongs to (EC-F11)', () => {
    const view = orderView(order({ phones: ['+919876543210'], emails: ['a@x.in'] }));
    expect(view).toEqual({
      number: '#1042',
      status: 'shipped',
      status_text: 'Shipped: on its way',
      payment: 'cash on delivery: pay when it arrives',
      items: ['Blue cotton kurta ×2'],
      tracking_url: 'https://track.example/AWB1',
    });
    expect(JSON.stringify(view)).not.toMatch(/9876|a@x/);
  });
});

describe('the order CSV', () => {
  it('reads a Shopify export: one row per item, merged into one order', () => {
    const { orders, problems } = parseOrderCsv(
      csv(
        [
          'Name,Email,Financial Status,Fulfillment Status,Lineitem name,Shipping Phone,Created at',
          '#1042,asha@example.in,pending,unfulfilled,Blue kurta,+91 98765 43210,2026-11-20 14:03:11 +0530',
          '#1042,,,,Red dupatta,,',
          '#1043,ravi@example.in,paid,fulfilled,Cotton shirt,,2026-11-21 10:00:00 +0530',
        ].join('\n'),
      ),
    );
    expect(problems).toEqual([]);
    expect(orders).toHaveLength(2);
    expect(orders[0]).toMatchObject({
      displayNumber: '#1042',
      key: '1042',
      phone: '+919876543210',
      email: 'asha@example.in',
      statusParts: ['unfulfilled', 'pending'],
      items: ['Blue kurta', 'Red dupatta'],
    });
  });

  it('reports bad rows by number, and refuses a file it can’t use', () => {
    const { orders, problems } = parseOrderCsv(
      csv(
        [
          'Order No;Mobile;Status;Tracking link;ETA',
          '1042;9876543210;Shipped;https://track.example/1;28/11/2026',
          ';9876543210;Shipped;;',
          '1044;12;Shipped;javascript:alert(1);someday',
          '1045;;Packed;;',
        ].join('\n'),
      ),
    );
    expect(orders.map((o) => o.displayNumber)).toEqual(['1042']);
    expect(orders[0]).toMatchObject({ eta: '2026-11-28', trackingUrl: 'https://track.example/1' });
    expect(problems).toEqual(
      expect.arrayContaining([
        { row: 3, reason: 'no order number' },
        { row: 4, reason: 'the phone number is not a phone number' },
        { row: 4, reason: 'the tracking link is not a web address' },
        { row: 4, reason: 'the delivery date is not a date' },
        { row: 5, reason: 'no phone or email, so no customer could find it' },
      ]),
    );
    expect(() => parseOrderCsv(csv('Order,Status\n1,Shipped'))).toThrow(CsvError);
    expect(() => parseOrderCsv(csv('Phone,Status\n9876543210,Shipped'))).toThrow(/order-number/);
  });

  it('takes the owner’s own column names', () => {
    const { orders } = parseOrderCsv(csv('Ref,Cell,State\nX-9,9876543210,Delivered'), {
      number: 'Ref',
      phone: 'Cell',
      status: 'State',
    });
    expect(orders[0]).toMatchObject({ key: 'X9', phone: '+919876543210' });
  });
});

describe('the products CSV', () => {
  it('reads prices in paise, stock words, duplicate SKUs and Shopify’s HTML', () => {
    const { rows, problems } = parseProductCsv(
      csv(
        [
          'Title,Variant SKU,Variant Price,Variant Inventory Qty,Body (HTML),URL',
          'Blue cotton kurta,K-101,"₹1,299.00",12,<p>Soft <b>cotton</b> &amp; breathable</p>,https://shop.example/k101',
          'Red kurta,K-102,999,0,,',
          'Blue kurta again,K-101,1500,3,,',
          'Mystery,K-103,ask us,1,,',
          ',,,,,https://shop.example/image.png',
        ].join('\n'),
      ),
      'tenant-1',
    );
    expect(rows).toEqual([
      expect.objectContaining({
        name: 'Blue cotton kurta',
        sku: 'K-101',
        pricePaise: 129_900,
        stock: 12,
        inStock: true,
        description: 'Soft cotton & breathable',
        url: 'https://shop.example/k101',
      }),
      expect.objectContaining({ name: 'Red kurta', pricePaise: 99_900, stock: 0, inStock: false }),
    ]);
    expect(problems).toEqual([
      { row: 4, reason: 'duplicate SKU K-101: the first row was kept' },
      { row: 5, reason: 'the price "ask us" is not a price' },
      { row: 6, reason: 'no product name' },
    ]);
  });
});

describe('signing requests to a business’s own API (D-085)', () => {
  it('is an HMAC-SHA256 over the version, time, method, path and body hash', () => {
    const signature = signOrderRequest('s3cret', {
      method: 'get',
      path: '/replyo/orders/1042',
      timestamp: 1_764_000_000,
    });
    const emptyBody = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const expected = createHmac('sha256', 's3cret')
      .update(`v1:1764000000:GET:/replyo/orders/1042:${emptyBody}`)
      .digest('hex');
    expect(signature).toBe(`v1=${expected}`);
  });
});
