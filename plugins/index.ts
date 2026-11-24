import type { ReplyoPlugin } from '@replyo/plugin-api';
import deliveryPincode from './delivery-pincode/index.js';

/**
 * The plugins this Replyo runs (D-048). To add yours: put it in a folder next to this file,
 * then import it and add it to the list below. Nothing in the core changes. See README.md.
 */
export const plugins: readonly ReplyoPlugin[] = [deliveryPincode];
