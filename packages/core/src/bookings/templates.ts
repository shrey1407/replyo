import { whatsapp } from '@replyo/channels';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { MessageTemplate } from '../outbound/queue.js';
import * as texts from '../texts.js';
import { BookingError } from './errors.js';
import { whenText } from './time.js';

const { whatsappTemplates } = schema;

/**
 * WhatsApp templates for bookings (docs/BOOKINGS.md §15). More than 24 hours after a customer
 * last wrote, WhatsApp takes nothing from a business but a template it approved: fixed words
 * with blanks ({{1}}, {{2}}…) filled in when sent. An account names its two templates here —
 * the reminder before a booking, and the team's approve / decline / cancel — with the language
 * each was approved in; Replyo fills in the blanks. With none named, the reminder is skipped
 * ("not reminded") and the customer isn't told ("call them"), as before templates.
 *
 * Templates belong to the business's WhatsApp account at Meta, so they are set per account, not
 * per bot. Meta keeps their words: the dashboard shows the words to submit (BOOKING_TEMPLATE_BODIES)
 * and sample values, which Meta's review asks for.
 */

export type TemplatePurpose = schema.TemplatePurpose;

/** One template as the account set it up. */
export interface TemplateSetting {
  name: string;
  language: string;
}

/** The dashboard's view: what is set, and what to create in WhatsApp Manager. */
export interface BookingTemplatesView {
  /** booking_reminder: the reminder before a booking. */
  reminder: TemplateSetting | null;
  /** booking_update: the team approved, declined or cancelled a booking. */
  update: TemplateSetting | null;
  guide: Record<'reminder' | 'update', TemplateGuide>;
}

export interface TemplateGuide {
  /** The name to give it in WhatsApp Manager (any other works, if it is set here). */
  suggestedName: TemplatePurpose;
  category: 'Utility';
  /** Its words, per language Replyo writes, with {{1}}… where Replyo fills in. */
  body: Record<texts.Lang, string>;
  /** Sample values for {{1}}… in order: Meta's review asks for them. */
  samples: Record<texts.Lang, string[]>;
}

const KEYS = { reminder: 'booking_reminder', update: 'booking_update' } as const;

/** A booking to show as an example: Mon 30 Nov 2026, 6–7 pm in Kolkata. */
const SAMPLE_START = new Date('2026-11-30T12:30:00Z');
const SAMPLE_END = new Date('2026-11-30T13:30:00Z');
const sampleFacts = (lang: texts.Lang): texts.BookingFacts => ({
  business: 'Kick Off Turf',
  reference: 'BK-UCAZ',
  service: '5-a-side match',
  when: whenText(lang, SAMPLE_START, SAMPLE_END, 'Asia/Kolkata'),
  resource: 'Turf A',
});

const guideFor = (purpose: TemplatePurpose): TemplateGuide => {
  const samples = (lang: texts.Lang) =>
    purpose === 'booking_reminder'
      ? texts.bookingReminderParameters(lang, sampleFacts(lang), 'tomorrow')
      : texts.bookingUpdateParameters(lang, sampleFacts(lang), { kind: 'approved' });
  return {
    suggestedName: purpose,
    category: 'Utility',
    body: texts.BOOKING_TEMPLATE_BODIES[purpose],
    samples: { en: samples('en'), hi: samples('hi') },
  };
};

const Template = z
  .object({
    name: z
      .string()
      .trim()
      .regex(
        whatsapp.TEMPLATE_NAME,
        "the template's name as WhatsApp Manager shows it: lowercase letters, digits and _",
      ),
    language: z
      .string()
      .trim()
      .regex(whatsapp.TEMPLATE_LANGUAGE, 'a language code like en, en_US or hi'),
  })
  .strict();

/** PUT /api/booking-templates: either or both; null takes one away. */
export const BookingTemplatesInput = z
  .object({ reminder: Template.nullable(), update: Template.nullable() })
  .partial()
  .strict()
  .refine((change) => Object.keys(change).length > 0, 'Nothing to change.');

function parse<T extends z.ZodType>(type: T, input: unknown): z.output<T> {
  const result = type.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new BookingError('invalid_input', `${where}${issue?.message ?? 'invalid input'}`);
  }
  return result.data;
}

async function viewOf(tx: TenantTx): Promise<BookingTemplatesView> {
  const rows = await tx.select().from(whatsappTemplates);
  const of = (purpose: TemplatePurpose) => {
    const row = rows.find((r) => r.purpose === purpose);
    return row ? { name: row.name, language: row.language } : null;
  };
  return {
    reminder: of('booking_reminder'),
    update: of('booking_update'),
    guide: { reminder: guideFor('booking_reminder'), update: guideFor('booking_update') },
  };
}

export async function getBookingTemplates(db: Db, tenantId: string): Promise<BookingTemplatesView> {
  return withTenant(db, tenantId, viewOf);
}

/** Sets or takes away the account's templates; the others stay as they were. */
export async function saveBookingTemplates(
  db: Db,
  tenantId: string,
  input: unknown,
): Promise<BookingTemplatesView> {
  const data = parse(BookingTemplatesInput, input);
  return withTenant(db, tenantId, async (tx) => {
    for (const key of ['reminder', 'update'] as const) {
      const value = data[key];
      if (value === undefined) continue;
      const purpose = KEYS[key];
      if (value === null) {
        await tx.delete(whatsappTemplates).where(eq(whatsappTemplates.purpose, purpose));
      } else {
        await tx
          .insert(whatsappTemplates)
          .values({ tenantId, purpose, name: value.name, language: value.language })
          .onConflictDoUpdate({
            target: [whatsappTemplates.tenantId, whatsappTemplates.purpose],
            set: { name: value.name, language: value.language },
          });
      }
    }
    return viewOf(tx);
  });
}

/** The account's template for this purpose, if it set one. */
export async function templateFor(
  tx: TenantTx,
  purpose: TemplatePurpose,
): Promise<TemplateSetting | undefined> {
  const [row] = await tx
    .select({ name: whatsappTemplates.name, language: whatsappTemplates.language })
    .from(whatsappTemplates)
    .where(eq(whatsappTemplates.purpose, purpose));
  return row;
}

/**
 * The message for the send queue: the template, its blanks (filled in the language it was
 * approved in) made one line each, as Meta wants them, and the same words for the chat to keep.
 */
export function templateMessage(
  setting: TemplateSetting,
  parameters: readonly string[],
  text: string,
): MessageTemplate {
  return {
    name: setting.name,
    language: setting.language,
    parameters: parameters.map((p) => whatsapp.templateParameter(p)),
    text,
  };
}
