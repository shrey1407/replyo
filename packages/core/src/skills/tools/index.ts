import { BOOKING_TOOLS } from '../../bookings/chat.js';
import { captureLeadTool } from '../leads.js';
import { getOrderStatusTool, listMyRecentOrdersTool } from '../orders/tools.js';
import { searchProductsTool } from '../products.js';
import { createSupportTicketTool } from '../tickets.js';
import type { CoreTool } from '../tool.js';
import { handoffTool, storeHoursTool } from './basic.js';

/** Replyo's own tools (ARCHITECTURE §6, "Tools"), each switched on by a skill (D-050). */
export const BUILT_IN_TOOLS: readonly CoreTool[] = [
  handoffTool,
  storeHoursTool,
  createSupportTicketTool,
  getOrderStatusTool,
  listMyRecentOrdersTool,
  searchProductsTool,
  captureLeadTool,
  // Bookings (docs/BOOKINGS.md §6): find, hold, confirm, list, cancel, move.
  ...BOOKING_TOOLS,
];
