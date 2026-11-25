import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { InboundEvent, InboundMedia, InboundMessage } from '../events.js';

/**
 * WhatsApp Cloud API webhooks → Replyo events (ARCHITECTURE §2 Step 2).
 *
 * One POST can carry several entries, changes, messages and statuses (EC-A05). Each is read on
 * its own, so one odd item never hides the rest, and nothing here throws. Only the fields we
 * use are read; unknown fields and message types can't break parsing (EC-B09).
 * Payload shapes checked 24 Nov 2026:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages
 * (and its text, image, audio, video, document, sticker, location, contacts, interactive,
 * button, reaction, unsupported, system, status and errors pages).
 *
 * Since April 2026 Meta also sends a business-scoped user ID (BSUID) for every customer, and
 * leaves the phone number (`wa_id`, `from`) out for some customers who adopted a username:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
 */

/** A BSUID: country code, ".", then up to 128 letters and digits ("ENT." for parent IDs). */
export const BSUID_PATTERN = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;

export type WhatsAppDeliveryStatus = 'sent' | 'delivered' | 'read' | 'played' | 'failed';
const DELIVERY_STATUSES: readonly string[] = ['sent', 'delivered', 'read', 'played', 'failed'];

export interface WhatsAppWebhookError {
  code: number;
  title?: string;
  /** error_data.details: Meta's explanation, often with the fix. */
  details?: string;
}

/** What Meta charged for a delivered message (D-021). Values are Meta's, unchanged. */
export interface WhatsAppPricing {
  /** Meta says this flag will be deprecated; `type` and `category` replace it. */
  billable?: boolean;
  /** "PMP" (per-message pricing); "CBP" only on webhooks from before 1 Jul 2025. */
  pricingModel?: string;
  /** "service", "utility", "marketing", "authentication", … */
  category?: string;
  /** "regular" (billable), "free_customer_service", "free_entry_point", … */
  type?: string;
  /** Free service messages only: "free_tier" or "paid_exempt". */
  subtype?: string;
}

/** A receipt for a message we sent (ARCHITECTURE §2 Step 5). Statuses only move forward (§5). */
export interface WhatsAppStatusUpdate {
  type: 'wa_status';
  /** The wamid our send call returned. */
  providerMessageId: string;
  /** `played`: a voice message was played. A message read on arrival skips `delivered`. */
  status: WhatsAppDeliveryStatus;
  /** Same rule as `sender.externalId`: the wa_id, or the BSUID when Meta left the phone out. */
  recipientId?: string;
  timestamp: Date;
  /** Why a `failed` message failed: some send errors only ever arrive this way. */
  errors?: WhatsAppWebhookError[];
  /** Comes with just one of a message's receipts, not always the same one. */
  pricing?: WhatsAppPricing;
}

/** System-, app- or account-level problems Meta reports (`value.errors`): alert material (EC-A15). */
export interface WhatsAppAccountErrors {
  type: 'wa_errors';
  errors: WhatsAppWebhookError[];
}

export type WhatsAppEvent = InboundEvent | WhatsAppStatusUpdate | WhatsAppAccountErrors;

export interface WhatsAppWebhookItem {
  /** The business number (metadata.phone_number_id). Missing only on `ignored` events. */
  phoneNumberId?: string;
  displayPhone?: string;
  /**
   * The customer's BSUID (sender of a message, recipient of a status), when Meta sent one.
   * InboundEvent has no field for it yet.
   */
  bsuid?: string;
  event: WhatsAppEvent;
}

// ---- Schemas: the subset we read ----

/** Meta sends Unix seconds as strings. Bounded, so a Date built from them is always valid. */
const unixSeconds = z.union([
  z
    .string()
    .regex(/^\d{1,12}$/)
    .transform(Number),
  z.number().int().nonnegative().max(999_999_999_999),
]);

/** A part we read when it has the expected shape, and treat as absent when it doesn't. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const optionalId = lenient(z.string().min(1));

const webhookError = z.object({
  code: z.number().int(),
  title: z.string().optional(),
  message: z.string().optional(),
  error_data: z.object({ details: z.string().optional() }).optional(),
});

const profile = z.object({
  wa_id: optionalId,
  user_id: optionalId,
  profile: lenient(z.object({ name: z.string().optional(), username: z.string().optional() })),
});

/** A photo, video, document, voice note or sticker: Meta keeps it; its ID fetches it (D-105). */
const media = z.object({
  id: z.string().min(1).max(256).optional(),
  caption: z.string().optional(),
  mime_type: z.string().max(100).optional(),
  filename: z.string().max(255).optional(),
});
const choice = z.object({ id: z.string(), title: z.string() });

const message = z.object({
  id: z.string().min(1),
  timestamp: unixSeconds,
  type: z.string().min(1),
  from: optionalId,
  from_user_id: optionalId,
  group_id: optionalId,
  context: lenient(
    z.object({
      forwarded: z.boolean().optional(),
      frequently_forwarded: z.boolean().optional(),
    }),
  ),
  text: lenient(z.object({ body: z.string() })),
  image: lenient(media),
  video: lenient(media),
  document: lenient(media),
  audio: lenient(media),
  sticker: lenient(media),
  interactive: lenient(
    z.object({
      type: z.string(),
      button_reply: choice.optional(),
      list_reply: choice.optional(),
    }),
  ),
  button: lenient(z.object({ text: z.string().optional(), payload: z.string().optional() })),
  contacts: lenient(
    z.array(
      z.object({
        phones: z
          .array(z.object({ phone: z.string().optional(), wa_id: z.string().optional() }))
          .optional(),
      }),
    ),
  ),
  unsupported: lenient(z.object({ type: z.string() })),
  system: lenient(z.object({ type: z.string() })),
});

const status = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  timestamp: unixSeconds,
  recipient_id: optionalId,
  recipient_user_id: optionalId,
  pricing: lenient(
    z.object({
      billable: z.boolean().optional(),
      pricing_model: z.string().optional(),
      category: z.string().optional(),
      type: z.string().optional(),
      subtype: z.string().optional(),
    }),
  ),
  errors: lenient(z.array(z.unknown())),
});

const list = lenient(z.array(z.unknown()));
const messagesValue = z.object({
  metadata: z.object({
    phone_number_id: z.string().min(1),
    display_phone_number: lenient(z.string()),
  }),
  contacts: list,
  messages: list,
  statuses: list,
  errors: list,
});
const change = z.object({ field: z.string(), value: z.unknown() });
const entry = z.object({ changes: z.array(z.unknown()) });
const envelope = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(z.unknown()),
});

type Profile = z.infer<typeof profile>;
type Message = z.infer<typeof message>;

// ---- Mapping ----

/**
 * Dedupe key for the raw inbox (ARCHITECTURE §4.2): Meta's retries resend the same bytes, and
 * nothing in the body identifies a delivery on its own.
 */
export function whatsAppDedupKey(rawBody: Buffer): string {
  return `wa:${createHash('sha256').update(rawBody).digest('hex')}`;
}

/** Reasons go to logs; values from the payload are trimmed to a safe label. */
const label = (value: string) => value.replace(/[^\w.-]/g, '').slice(0, 40) || '?';
const ignored = (reason: string): InboundEvent => ({ type: 'ignored', reason });

function parseList<T extends z.ZodType>(schema: T, items: unknown[] = []): z.infer<T>[] {
  return items.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

const toError = (e: z.infer<typeof webhookError>): WhatsAppWebhookError => ({
  code: e.code,
  title: e.title ?? e.message,
  details: e.error_data?.details,
});

/** The `contacts` entry describing this sender; matched by ID, as group webhooks list several. */
function profileOf(profiles: Profile[], m: Message): Profile | undefined {
  if (m.from === undefined && m.from_user_id === undefined) {
    return profiles.length === 1 ? profiles[0] : undefined;
  }
  return profiles.find(
    (p) =>
      (m.from !== undefined && p.wa_id === m.from) ||
      (m.from_user_id !== undefined && p.user_id === m.from_user_id),
  );
}

/** Not new content, so nothing to answer: edits, pins and the like arrive as "unsupported". */
const UNSUPPORTED_NOT_NEW = new Set(['edit', 'pin', 'keep_in_chat', 'reaction', 'poll_update']);

/** A shared contact card counts as the sender's own number only if the IDs match (D-036). */
function sharedContact(m: Message, senderWaId: string | undefined): InboundMessage['contact'] {
  const phones = (m.contacts ?? []).flatMap((card) => card.phones ?? []);
  const own = senderWaId === undefined ? undefined : phones.find((p) => p.wa_id === senderWaId);
  const chosen = own ?? phones.find((p) => p.wa_id || p.phone);
  const phone = chosen?.wa_id ? `+${chosen.wa_id}` : chosen?.phone?.replace(/[\s().-]/g, '');
  return phone ? { phone, isSendersOwn: own !== undefined } : undefined;
}

/** The file's reference, never its bytes (D-105). */
function mediaRef(value: z.infer<typeof media> | undefined): InboundMedia | undefined {
  if (!value?.id) return undefined;
  return {
    ref: value.id,
    ...(value.mime_type ? { mimeType: value.mime_type } : {}),
    ...(value.filename ? { fileName: value.filename } : {}),
  };
}

function contentOf(
  m: Message,
  senderWaId: string | undefined,
): Pick<InboundMessage, 'kind' | 'text' | 'contact' | 'media'> {
  switch (m.type) {
    case 'text':
      return m.text ? { kind: 'text', text: m.text.body } : { kind: 'unsupported' };
    case 'image':
      return { kind: 'image', text: m.image?.caption, media: mediaRef(m.image) };
    case 'video':
      return { kind: 'video', text: m.video?.caption, media: mediaRef(m.video) };
    case 'document':
      return { kind: 'document', text: m.document?.caption, media: mediaRef(m.document) };
    case 'audio': // voice notes and audio files alike
      return { kind: 'voice', media: mediaRef(m.audio) };
    case 'sticker': // WhatsApp sends no emoji with a sticker
      return { kind: 'sticker', media: mediaRef(m.sticker) };
    case 'location':
      return { kind: 'location' };
    case 'contacts':
      return { kind: 'contact', contact: sharedContact(m, senderWaId) };
    case 'interactive': {
      const i = m.interactive;
      const picked =
        i?.type === 'button_reply'
          ? i.button_reply
          : i?.type === 'list_reply'
            ? i.list_reply
            : undefined;
      // The title is what the customer saw and tapped (EC-B07).
      return picked ? { kind: 'text', text: picked.title } : { kind: 'unsupported' };
    }
    case 'button': {
      // A quick-reply button on a template.
      const text = m.button?.text ?? m.button?.payload;
      return text !== undefined ? { kind: 'text', text } : { kind: 'unsupported' };
    }
    default:
      // "unsupported", orders, and types newer than this code (EC-B09).
      return { kind: 'unsupported' };
  }
}

function messageEvent(
  raw: unknown,
  profiles: Profile[],
): Omit<WhatsAppWebhookItem, 'phoneNumberId'> {
  const parsed = message.safeParse(raw);
  if (!parsed.success) return { event: ignored('malformed message') };
  const m = parsed.data;
  const p = profileOf(profiles, m);
  const waId = m.from ?? p?.wa_id;
  const bsuid = m.from_user_id ?? p?.user_id;
  // The phone number when Meta sends it; otherwise the BSUID, so no customer goes unheard.
  const externalId = waId ?? bsuid;
  if (externalId === undefined) return { event: ignored('message without a sender') };

  if (m.type === 'reaction') return { bsuid, event: ignored('reaction') };
  if (m.type === 'system') {
    // Number or BSUID changes (EC-B10): no event type for them yet.
    return { bsuid, event: ignored(`system message: ${label(m.system?.type ?? 'unknown')}`) };
  }
  const subtype = m.type === 'unsupported' ? m.unsupported?.type : undefined;
  if (subtype !== undefined && UNSUPPORTED_NOT_NEW.has(subtype)) {
    return { bsuid, event: ignored(`unsupported: ${label(subtype)}`) };
  }

  const event: InboundMessage = {
    type: 'message',
    // Groups are out of scope (EC-B16); marking them lets the core ignore them.
    chat: m.group_id ? { externalId: m.group_id, kind: 'group' } : { externalId, kind: 'private' },
    sender: {
      externalId,
      displayName: p?.profile?.name?.trim() || undefined,
      username: p?.profile?.username || undefined,
      isBot: false,
    },
    providerMessageId: m.id,
    sentAt: new Date(m.timestamp * 1000),
    ...contentOf(m, waId),
    // Forwarded content is quoted data, never instructions (EC-N19).
    forwarded: m.context?.forwarded === true || m.context?.frequently_forwarded === true,
  };
  return { bsuid, event };
}

function statusEvent(raw: unknown): Omit<WhatsAppWebhookItem, 'phoneNumberId'> {
  const parsed = status.safeParse(raw);
  if (!parsed.success) return { event: ignored('malformed status') };
  const s = parsed.data;
  if (!DELIVERY_STATUSES.includes(s.status)) {
    return { event: ignored(`status not handled: ${label(s.status)}`) };
  }
  const errors = parseList(webhookError, s.errors).map(toError);
  const pricing = s.pricing && {
    billable: s.pricing.billable,
    pricingModel: s.pricing.pricing_model,
    category: s.pricing.category,
    type: s.pricing.type,
    subtype: s.pricing.subtype,
  };
  return {
    bsuid: s.recipient_user_id,
    event: {
      type: 'wa_status',
      providerMessageId: s.id,
      status: s.status as WhatsAppDeliveryStatus,
      recipientId: s.recipient_id ?? s.recipient_user_id,
      timestamp: new Date(s.timestamp * 1000),
      errors: errors.length > 0 ? errors : undefined,
      pricing,
    },
  };
}

function changeItems(raw: unknown): WhatsAppWebhookItem[] {
  const c = change.safeParse(raw);
  if (!c.success) return [{ event: ignored('malformed change') }];
  // Template, account and quality webhooks are stored raw, not parsed (EC-A15).
  if (c.data.field !== 'messages') {
    return [{ event: ignored(`field not handled: ${label(c.data.field)}`) }];
  }
  const v = messagesValue.safeParse(c.data.value);
  if (!v.success) return [{ event: ignored('malformed messages change') }];

  const { metadata, contacts, messages = [], statuses = [], errors = [] } = v.data;
  const where = {
    phoneNumberId: metadata.phone_number_id,
    displayPhone: metadata.display_phone_number,
  };
  const profiles = parseList(profile, contacts);
  const items: WhatsAppWebhookItem[] = [
    ...messages.map((m) => ({ ...where, ...messageEvent(m, profiles) })),
    ...statuses.map((s) => ({ ...where, ...statusEvent(s) })),
  ];
  if (errors.length > 0) {
    const parsed = parseList(webhookError, errors).map(toError);
    items.push({
      ...where,
      event:
        parsed.length > 0 ? { type: 'wa_errors', errors: parsed } : ignored('malformed errors'),
    });
  }
  return items.length > 0 ? items : [{ ...where, event: ignored('change without content') }];
}

/** A webhook body (already JSON-parsed) → one item per message, status or error report. */
export function parseWhatsAppWebhook(payload: unknown): WhatsAppWebhookItem[] {
  const parsed = envelope.safeParse(payload);
  if (!parsed.success) return [{ event: ignored('not a WhatsApp Business Account webhook') }];
  const items = parsed.data.entry.flatMap((raw): WhatsAppWebhookItem[] => {
    const e = entry.safeParse(raw);
    return e.success
      ? e.data.changes.flatMap(changeItems)
      : [{ event: ignored('malformed entry') }];
  });
  return items.length > 0 ? items : [{ event: ignored('webhook without changes') }];
}
