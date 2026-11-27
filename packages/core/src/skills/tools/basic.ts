import { z } from 'zod';
import { hoursReport } from '../hours.js';
import { defineCoreTool } from '../tool.js';

/**
 * Hand the chat to a person (D-017). The tool only records the decision: the turn switches the
 * chat to a person and sends the handover text once the answer is checked, at the last moment,
 * so a human takeover still wins every race.
 */
export const handoffTool = defineCoreTool({
  name: 'handoff_to_human',
  description:
    'Hands this chat to a person from the team. Use it when the person asks for a human, is ' +
    'upset, or needs something only the team can do. Leave your reply empty afterwards: the ' +
    'handover message is sent for you.',
  input: z.object({ reason: z.string().trim().min(1).max(200) }),
  skills: ['handoff'],
  run: (input, ctx) => {
    if (!ctx.session) {
      return Promise.resolve({ ok: false, details: 'Only a real chat can be handed over.' });
    }
    ctx.effects.handoff = { note: input.reason };
    return Promise.resolve({ ok: true });
  },
});

/** Opening hours, computed by code from the bot's settings (EC-F09). */
export const storeHoursTool = defineCoreTool({
  name: 'get_store_hours',
  description:
    'The opening hours (when the business is open and its team answers): whether it is open ' +
    'now, today’s hours, the next opening, the weekly hours and coming holidays. Use it for ' +
    'questions about opening times or holidays. They say nothing about delivery days or ' +
    'times. Pass a date (YYYY-MM-DD) to ask about one day.',
  input: z.object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date like 2026-12-25')
      .optional(),
  }),
  // Any bot whose owner set up hours: a clinic's Q&A bot needs them as much as a shop's.
  available: (settings) => settings.hours !== undefined,
  run: (input, ctx) =>
    Promise.resolve(hoursReport(ctx.settings.hours!, ctx.now, ctx.settings.timezone, input.date)),
});
