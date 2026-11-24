/** The sample plugin (D-048): a tool added from outside the core, checked like any other. */
import { PLUGIN_API_VERSION } from '@replyo/plugin-api';
import { describe, expect, it } from 'vitest';
import deliveryPincode, {
  checkDeliveryPincode,
  serviceability,
} from '../delivery-pincode/index.js';
import { plugins } from '../index.js';

describe('delivery-pincode plugin', () => {
  it('is listed, and written for this plugin interface', () => {
    expect(plugins).toContain(deliveryPincode);
    expect(deliveryPincode.apiVersion).toBe(PLUGIN_API_VERSION);
    expect(checkDeliveryPincode.skills).toEqual(['orders']);
  });

  it('accepts only 6-digit Indian pin codes', () => {
    const valid = (pincode: unknown) => checkDeliveryPincode.input.safeParse({ pincode }).success;
    expect(valid('560001')).toBe(true);
    expect(valid('056001')).toBe(false);
    expect(valid('56001')).toBe(false);
    expect(valid('5600011')).toBe(false);
    expect(valid(560001)).toBe(false);
  });

  it('answers from its delivery table', () => {
    expect(serviceability('560001')).toMatchObject({
      deliverable: true,
      days: '1–2',
      area: 'Bengaluru',
    });
    expect(serviceability('744101')).toMatchObject({ deliverable: true, cash_on_delivery: false });
    expect(serviceability('999001')).toMatchObject({ deliverable: false });
    expect(serviceability('302001')).toMatchObject({ deliverable: true, days: '3–5' });
  });
});
