import { definePlugin, defineTool, PLUGIN_API_VERSION } from '@replyo/plugin-api';
import { z } from 'zod';

/**
 * A sample plugin (D-048): "Do you deliver to 560001?" answered from a delivery table, the
 * way a shop would wire in its courier's serviceability API. It adds one tool and touches no
 * core code: Replyo offers it to customer-care bots, checks the AI's input against the schema,
 * and stops it after 5 seconds.
 *
 * The rules below are a demo table, not real courier data: metro pin codes in 1–2 days,
 * islands slower and prepaid only, Army postal codes not served, everything else in 3–5 days.
 */

/** First three digits of a metro's pin codes. */
const METROS: Record<string, string> = {
  '110': 'Delhi',
  '400': 'Mumbai',
  '560': 'Bengaluru',
  '600': 'Chennai',
  '700': 'Kolkata',
  '500': 'Hyderabad',
  '411': 'Pune',
  '380': 'Ahmedabad',
};

export interface Serviceability {
  pincode: string;
  deliverable: boolean;
  /** Working days, e.g. "1–2". */
  days?: string;
  cash_on_delivery?: boolean;
  area?: string;
  note?: string;
}

/** The demo table. A real plugin would call its courier here, passing `context.signal`. */
export function serviceability(pincode: string): Serviceability {
  const prefix = pincode.slice(0, 3);
  if (pincode.startsWith('9')) {
    return { pincode, deliverable: false, note: 'Army postal pin codes are not served.' };
  }
  if (prefix === '744') {
    return {
      pincode,
      deliverable: true,
      days: '7–10',
      cash_on_delivery: false,
      area: 'Andaman and Nicobar Islands',
      note: 'Prepaid orders only.',
    };
  }
  const metro = METROS[prefix];
  if (metro)
    return { pincode, deliverable: true, days: '1–2', cash_on_delivery: true, area: metro };
  return { pincode, deliverable: true, days: '3–5', cash_on_delivery: true };
}

export const checkDeliveryPincode = defineTool({
  name: 'check_delivery_pincode',
  description:
    'Checks whether the shop delivers to an Indian pin code (6 digits), how many working days ' +
    'delivery takes, and whether cash on delivery is available there. Use it when someone asks ' +
    'about delivery to a pin code.',
  // A pin code is 6 digits and never starts with 0.
  input: z.object({ pincode: z.string().regex(/^[1-9]\d{5}$/, 'a 6-digit Indian pin code') }),
  skills: ['orders'],
  run: ({ pincode }) => Promise.resolve(serviceability(pincode)),
});

export default definePlugin({
  apiVersion: PLUGIN_API_VERSION,
  name: 'delivery-pincode',
  tools: [checkDeliveryPincode],
});
