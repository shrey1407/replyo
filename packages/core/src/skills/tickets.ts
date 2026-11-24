import { isUniqueViolation, schema, withTenant, type Db } from '@replyo/db';
import { and, count, desc, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { redactSensitive } from '../ai/redact.js';
import { defineCoreTool } from './tool.js';

const { supportTickets } = schema;

/**
 * Support tickets (ARCHITECTURE §6, "Tools"): a problem the team follows up on, raised by the AI
 * for the customer. One open ticket per chat, so asking twice gives the same number (EC-F10);
 * at most 3 a day per customer. Numbers count up per account from T-1001, so people can quote
 * them; the database enforces both rules, so two turns racing can't break them.
 */

export const TICKET_LIMITS = { perCustomerPerDay: 3, firstNumber: 1001 } as const;

export type Ticket = typeof supportTickets.$inferSelect;
export const ticketLabel = (number: number) => `T-${number}`;

export interface OpenTicketInput {
  tenantId: string;
  botId: string;
  conversationId: string;
  contactId: string;
  summary: string;
  category: Ticket['category'];
  priority: Ticket['priority'];
}

export type OpenTicketResult =
  { status: 'created' | 'already_open'; ticket: string } | { status: 'limit_reached' };

export async function openTicket(db: Db, input: OpenTicketInput): Promise<OpenTicketResult> {
  const summary = redactSensitive(input.summary).replace(/\s+/g, ' ').trim().slice(0, 500);
  // A unique-index race (two turns at once) aborts the transaction: start it again.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withTenant(db, input.tenantId, async (tx): Promise<OpenTicketResult> => {
        const [open] = await tx
          .select({ number: supportTickets.number })
          .from(supportTickets)
          .where(
            and(
              eq(supportTickets.conversationId, input.conversationId),
              eq(supportTickets.status, 'open'),
            ),
          );
        if (open) return { status: 'already_open', ticket: ticketLabel(open.number) };
        const [today] = await tx
          .select({ n: count() })
          .from(supportTickets)
          .where(
            and(
              eq(supportTickets.contactId, input.contactId),
              gte(supportTickets.createdAt, sql`now() - interval '1 day'`),
            ),
          );
        if ((today?.n ?? 0) >= TICKET_LIMITS.perCustomerPerDay) return { status: 'limit_reached' };
        const [created] = await tx
          .insert(supportTickets)
          .values({
            tenantId: input.tenantId,
            botId: input.botId,
            conversationId: input.conversationId,
            contactId: input.contactId,
            summary: summary || 'No summary',
            category: input.category,
            priority: input.priority,
            // RLS shows only this account's tickets, so this counts per account.
            number: sql`(SELECT coalesce(max(${supportTickets.number}), ${TICKET_LIMITS.firstNumber - 1}) + 1 FROM ${supportTickets})`,
          })
          .returning({ number: supportTickets.number });
        return { status: 'created', ticket: ticketLabel(created!.number) };
      });
    } catch (err) {
      if (attempt < 3 && isUniqueViolation(err)) continue;
      throw err;
    }
  }
}

/** An account's tickets, newest first (the command line, until the inbox). */
export function listTickets(db: Db, tenantId: string, botId: string, limit = 50) {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.botId, botId))
      .orderBy(desc(supportTickets.createdAt))
      .limit(limit),
  );
}

export const createSupportTicketTool = defineCoreTool({
  name: 'create_support_ticket',
  description:
    'Raises a support ticket so the team follows up: for a problem you cannot solve in the chat ' +
    '(a damaged item, a refund, a wrong delivery). Write a short summary of the problem in ' +
    'English. Tell the person the ticket number it returns. Asking again in the same chat ' +
    'returns the same ticket.',
  input: z.object({
    summary: z.string().trim().min(5).max(500),
    category: z.enum(schema.TICKET_CATEGORIES).default('other'),
    priority: z.enum(schema.TICKET_PRIORITIES).default('normal'),
  }),
  skills: ['tickets'],
  run: async (input, ctx) => {
    if (!ctx.session) {
      return { status: 'unavailable', details: 'Tickets can only be raised from a real chat.' };
    }
    const result = await openTicket(ctx.db, {
      tenantId: ctx.tenantId,
      botId: ctx.botId,
      conversationId: ctx.session.conversationId,
      contactId: ctx.session.contactId,
      ...input,
    });
    return result.status === 'limit_reached'
      ? {
          status: 'limit_reached',
          details: 'This person already raised 3 tickets today; the team has them.',
        }
      : result;
  },
});
