import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { maskString } from '@replyo/observability';
import { and, desc, eq, gt, gte } from 'drizzle-orm';
import { z } from 'zod';
import * as texts from '../texts.js';
import { isCallablePhone, normalizeEmail, normalizePhone } from './contact-details.js';
import { defineCoreTool, type ToolChat } from './tool.js';

const { channels, conversations, leads, messages, notifications, skillSettings } = schema;

/** A reply counts as seen once the app accepted it. */
const DELIVERED = ['sent', 'delivered', 'read'] as const;

/**
 * Lead capture (PLAN Phase 5, D-087): when someone is interested, the bot asks for their name
 * and phone — once per chat, under a fixed consent line saying how the details will be used —
 * and saves them only when the person answers with them.
 *
 * The AI never handles the details themselves: it says *that* the person gave them, and
 * Replyo reads the phone and email from the person's own messages (or the number WhatsApp or
 * Telegram verified), checks them, and saves them. So the AI can't invent, mistype or carry a
 * number from somewhere else. Nothing personal is stored before consent (T-45).
 */

export type Lead = typeof leads.$inferSelect;

const PHONE_LIKE = /\+?\d[\d\s().-]{6,18}\d/g;
const EMAIL_LIKE = /[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,24}/gi;

/** The last valid phone and email in what the person wrote. */
export function contactDetailsIn(texts: string[]): { phone?: string; email?: string } {
  let phone: string | undefined;
  let email: string | undefined;
  for (const text of texts) {
    for (const match of text.match(PHONE_LIKE) ?? []) {
      const candidate = normalizePhone(match);
      if (candidate && isCallablePhone(candidate)) phone = candidate;
    }
    for (const match of text.match(EMAIL_LIKE) ?? []) {
      const candidate = normalizeEmail(match);
      if (candidate) email = candidate;
    }
  }
  return { ...(phone ? { phone } : {}), ...(email ? { email } : {}) };
}

/** Each word of the name is in what they wrote: the AI can't save a name it made up. */
export function nameTheyWrote(name: string, written: string[]): boolean {
  const said = written.join(' ').toLowerCase();
  const words = name
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  return words.length > 0 && words.every((word) => said.includes(word));
}

/** What the person wrote in this chat since `since`, oldest first. */
async function writtenSince(tx: TenantTx, conversationId: string, since: Date): Promise<string[]> {
  const rows = await tx
    .select({ text: messages.text })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, 'inbound'),
        gt(messages.createdAt, since),
      ),
    )
    .orderBy(messages.createdAt);
  return rows.map((r) => r.text ?? '');
}

/** Has the person sent anything (text or a shared contact) since the consent line? */
async function answeredSince(tx: TenantTx, conversationId: string, since: Date) {
  const [row] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, 'inbound'),
        gt(messages.createdAt, since),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export type CaptureStep = 'ask' | 'save' | 'declined';

export type CaptureResult =
  | { status: 'already_asked' | 'waiting' | 'declined' | 'already_saved' | 'saved' }
  /** Not asked yet: the turn shows the consent line, and records the ask with it. */
  | { status: 'asking'; interest?: string }
  | { status: 'invalid'; details: string };

/** Records an ask with the reply that carries the consent line (the turn, same transaction). */
export async function recordLeadAsk(
  tx: TenantTx,
  input: {
    tenantId: string;
    botId: string;
    conversationId: string;
    contactId: string;
    consentMessageId: string;
    interest?: string;
  },
): Promise<void> {
  await tx
    .insert(leads)
    .values({
      tenantId: input.tenantId,
      botId: input.botId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      status: 'asked',
      consentVersion: texts.LEAD_CONSENT_VERSION,
      consentMessageId: input.consentMessageId,
      ...(input.interest ? { interest: input.interest } : {}),
    })
    .onConflictDoNothing();
}

/** The whole lead flow, for one chat: ask once, then save with consent, or note a no. */
export async function captureLead(
  db: Db,
  input: {
    tenantId: string;
    botId: string;
    chat: ToolChat;
    step: CaptureStep;
    interest?: string;
    name?: string;
  },
): Promise<CaptureResult> {
  return withTenant(db, input.tenantId, async (tx) => {
    const { chat } = input;
    const [existing] = await tx
      .select()
      .from(leads)
      .where(eq(leads.conversationId, chat.conversationId))
      .for('update');
    if (existing?.status === 'saved') return { status: 'already_saved' };
    if (existing?.status === 'declined') return { status: 'declined' };
    const interest = input.interest ? maskString(input.interest).slice(0, 300) : undefined;

    if (input.step === 'declined') {
      if (existing) {
        await tx.update(leads).set({ status: 'declined' }).where(eq(leads.id, existing.id));
      } else {
        await tx.insert(leads).values({
          tenantId: input.tenantId,
          botId: input.botId,
          conversationId: chat.conversationId,
          contactId: chat.contactId,
          status: 'declined',
          consentVersion: texts.LEAD_CONSENT_VERSION,
          ...(interest ? { interest } : {}),
        });
      }
      return { status: 'declined' };
    }

    // Asking — or saving before the consent line was ever shown: show it first, always. The
    // turn records the ask with the message that carries the line.
    if (!existing) return { status: 'asking', ...(interest ? { interest } : {}) };
    if (input.step === 'ask') return { status: 'already_asked' };

    // Saving: the consent line reached them, and they answered after it.
    const [line] = existing.consentMessageId
      ? await tx
          .select({ status: messages.status })
          .from(messages)
          .where(eq(messages.id, existing.consentMessageId))
      : [];
    if (!line || !(DELIVERED as readonly string[]).includes(line.status)) {
      return { status: 'waiting' };
    }
    if (!(await answeredSince(tx, chat.conversationId, existing.askedAt))) {
      return { status: 'waiting' };
    }
    // Their own words in this chat (the last day: details given just before the line count once
    // they've answered it), or what the channel verified.
    const written = await writtenSince(
      tx,
      chat.conversationId,
      new Date(Math.min(existing.askedAt.getTime(), Date.now() - 86_400_000)),
    );
    const typed = contactDetailsIn(written);
    const phone = typed.phone ?? chat.identity.phoneE164;
    const email = typed.email ?? chat.identity.email;
    if (!phone && !email) {
      return {
        status: 'invalid',
        details:
          'No phone number or email in their messages. Ask them to check it (an Indian mobile has 10 digits). Do not ask for consent again.',
      };
    }
    const name =
      input.name && nameTheyWrote(input.name, written)
        ? maskString(input.name).replace(/\s+/g, ' ').trim().slice(0, 120)
        : undefined;
    const [saved] = await tx
      .update(leads)
      .set({
        status: 'saved',
        ...(name ? { name } : {}),
        ...(phone ? { phoneE164: phone } : {}),
        ...(email ? { email } : {}),
        ...(interest ? { interest } : {}),
        consentedAt: new Date(),
      })
      .where(eq(leads.id, existing.id))
      .returning({ id: leads.id });
    // The owner hears about it by email, from the outbox (D-088), if they set an address.
    const [settings] = await tx
      .select({ alertEmail: skillSettings.alertEmail })
      .from(skillSettings)
      .where(eq(skillSettings.botId, input.botId));
    if (settings?.alertEmail) {
      await tx
        .insert(notifications)
        .values({
          tenantId: input.tenantId,
          botId: input.botId,
          kind: 'lead',
          subjectId: saved!.id,
        })
        .onConflictDoNothing();
    }
    return { status: 'saved' };
  });
}

const STATUS_NOTE: Record<string, string> = {
  asking:
    'Ask for their name and phone number in one short sentence. The consent line is added under your reply for you.',
  already_asked:
    'You already asked once: do not ask again. If they have just given their details, call capture_lead with step "save".',
  waiting: 'Wait for their answer before saving.',
  declined: 'They said no: never ask again, and carry on helping.',
  already_saved: 'Their details are already saved: do not ask again.',
  saved: 'Saved. Thank them and say the team will contact them.',
};

export const captureLeadTool = defineCoreTool({
  name: 'capture_lead',
  description:
    'For someone interested (they want a call back, to join, to buy, a demo): step "ask" to ' +
    'ask for their name and phone — only once per chat, and only when they are interested; ' +
    'step "save" once they have answered with their details (Replyo reads the number and email ' +
    'from their own messages, so never repeat them here); step "declined" if they say no. ' +
    '`interest` is what they want, in a few English words; `name` as they wrote it.',
  input: z.object({
    step: z.enum(['ask', 'save', 'declined']),
    interest: z.string().trim().min(2).max(300).optional(),
    name: z.string().trim().min(1).max(120).optional(),
  }),
  skills: ['leads'],
  run: async (input, ctx) => {
    if (!ctx.session) {
      return { status: 'unavailable', details: 'Leads can only be taken in a real chat.' };
    }
    const result = await captureLead(ctx.db, {
      tenantId: ctx.tenantId,
      botId: ctx.botId,
      chat: ctx.session,
      step: input.step,
      ...(input.interest ? { interest: input.interest } : {}),
      ...(input.name ? { name: input.name } : {}),
    });
    if (result.status === 'asking') {
      ctx.effects.leadConsent = result.interest ? { interest: result.interest } : {};
    }
    return 'details' in result
      ? { status: result.status, details: result.details }
      : { status: result.status, details: STATUS_NOTE[result.status] };
  },
});

export interface LeadRow {
  id: string;
  botId: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  interest: string | null;
  channel: string;
  consentVersion: number;
  consentedAt: Date;
}

/** Saved leads, newest first: one bot's, or (no bot) the whole account's for the dashboard. */
export async function listLeads(
  db: Db,
  tenantId: string,
  botId: string | undefined,
  options: { since?: Date; limit?: number } = {},
): Promise<LeadRow[]> {
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        id: leads.id,
        botId: leads.botId,
        name: leads.name,
        phone: leads.phoneE164,
        email: leads.email,
        interest: leads.interest,
        channel: channels.type,
        consentVersion: leads.consentVersion,
        consentedAt: leads.consentedAt,
      })
      .from(leads)
      .innerJoin(conversations, eq(conversations.id, leads.conversationId))
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .where(
        and(
          botId ? eq(leads.botId, botId) : undefined,
          eq(leads.status, 'saved'),
          ...(options.since ? [gte(leads.consentedAt, options.since)] : []),
        ),
      )
      .orderBy(desc(leads.consentedAt))
      .limit(options.limit ?? 10_000),
  );
  return rows.map((row) => ({ ...row, consentedAt: row.consentedAt! }));
}

/**
 * One cell of a CSV a spreadsheet will open: quoted, and never starting with = + - @ or a tab,
 * which Excel and Sheets would run as a formula (CSV injection, OWASP).
 */
export function csvCell(value: string | number | null | undefined): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** The leads as a CSV for the owner (UTF-8 with a BOM, so Excel shows Hindi names right). */
export function leadsCsv(rows: LeadRow[]): string {
  const header = ['Date', 'Name', 'Phone', 'Email', 'Interested in', 'Channel', 'Consent version'];
  const lines = rows.map((row) =>
    [
      row.consentedAt.toISOString(),
      row.name,
      row.phone,
      row.email,
      row.interest,
      row.channel,
      row.consentVersion,
    ]
      .map(csvCell)
      .join(','),
  );
  return `\uFEFF${[header.map(csvCell).join(','), ...lines].join('\r\n')}\r\n`;
}
