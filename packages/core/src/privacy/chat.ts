import type { telegram } from '@replyo/channels';
import { identityHash, randomToken } from '@replyo/crypto';
import { schema, type TenantTx } from '@replyo/db';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import * as texts from '../texts.js';
import { requestErasureIn } from './erasure.js';

const { contacts, optOuts, pendingActions } = schema;

/**
 * "Delete my data" inside the chat (SECURITY.md §7.3, EC-J04): code handles it, never the AI
 * (D-016). The person is asked first; on Telegram with two buttons carrying one random,
 * single-use nonce that expires in 30 minutes (EC-N34), elsewhere with a reply word. On "yes",
 * a request is recorded — keyed hashes only — and one last message goes out; the worker's
 * erasure job deletes everything shortly after (erasure.ts).
 */

export const ERASE_CONFIRM_MS = 30 * 60_000;
/** Time for the last message to go out before the data it belongs to is deleted. */
export const ERASE_AFTER_MS = 30_000;

type Contact = typeof contacts.$inferSelect;

export interface ChatErasureContext {
  tx: TenantTx;
  tenantId: string;
  channelType: string;
  business: string;
  /** IDENTITY_HASH_PEPPER (D-018). */
  pepper: string;
  /** Queues a message to the person; it goes out even after an opt-out (purpose compliance). */
  reply(text: string, buttons?: telegram.InlineButton[][]): Promise<void>;
}

/** Asks before deleting anything. */
export async function askToErase(
  ctx: ChatErasureContext,
  contact: Contact,
  lang: texts.Lang,
): Promise<void> {
  const nonce = randomToken(16);
  await ctx.tx.insert(pendingActions).values({
    tenantId: ctx.tenantId,
    contactId: contact.id,
    action: 'erase',
    nonce,
    expiresAt: new Date(Date.now() + ERASE_CONFIRM_MS),
  });
  if (ctx.channelType === 'telegram') {
    const labels = texts.eraseButtons(lang);
    // One nonce, two verbs: whichever is tapped first uses it up.
    await ctx.reply(texts.eraseQuestion(lang, ctx.business), [
      [
        { text: labels.erase, callback_data: `v1:erase:${nonce}` },
        { text: labels.keep, callback_data: `v1:keep:${nonce}` },
      ],
    ]);
  } else {
    await ctx.reply(texts.eraseQuestionByKeyword(lang, ctx.business));
  }
}

/** The person said yes: record the request, and say this is the last message about it. */
export async function confirmErasure(
  ctx: ChatErasureContext,
  contact: Contact,
  lang: texts.Lang,
): Promise<void> {
  const { alsoErases } = await requestErasureIn(ctx.tx, {
    tenantId: ctx.tenantId,
    contact,
    channelType: ctx.channelType,
    pepper: ctx.pepper,
    source: 'customer',
    notBefore: new Date(Date.now() + ERASE_AFTER_MS),
  });
  await ctx.reply(texts.eraseScheduled(lang, ctx.business, alsoErases > 0));
}

/** WhatsApp's DELETE EVERYTHING: works only within 30 minutes of being asked. */
export async function confirmErasureByKeyword(
  ctx: ChatErasureContext,
  contact: Contact,
  lang: texts.Lang,
): Promise<boolean> {
  const [open] = await ctx.tx
    .select({ id: pendingActions.id })
    .from(pendingActions)
    .where(
      and(
        eq(pendingActions.contactId, contact.id),
        eq(pendingActions.action, 'erase'),
        isNull(pendingActions.usedAt),
        gt(pendingActions.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(pendingActions.createdAt))
    .limit(1)
    .for('update');
  if (!open) return false;
  await ctx.tx
    .update(pendingActions)
    .set({ usedAt: new Date() })
    .where(eq(pendingActions.id, open.id));
  await confirmErasure(ctx, contact, lang);
  return true;
}

/**
 * The erase question's button, if it is real, unused, unexpired and tapped by the person it was
 * sent to (EC-N34). Uses it up.
 */
export async function takeEraseButton(
  tx: TenantTx,
  input: { nonce: string; channelId: string; senderExternalId: string },
): Promise<Contact | undefined> {
  const [pending] = await tx
    .select({ id: pendingActions.id, contact: contacts })
    .from(pendingActions)
    .innerJoin(contacts, eq(contacts.id, pendingActions.contactId))
    .where(
      and(
        eq(pendingActions.nonce, input.nonce),
        eq(pendingActions.action, 'erase'),
        isNull(pendingActions.usedAt),
        gt(pendingActions.expiresAt, new Date()),
        eq(contacts.externalId, input.senderExternalId),
        eq(contacts.channelId, input.channelId),
      ),
    )
    .for('update');
  if (!pending) return undefined;
  await tx
    .update(pendingActions)
    .set({ usedAt: new Date() })
    .where(eq(pendingActions.id, pending.id));
  return pending.contact;
}

/**
 * Someone who opted out and then had their data erased stays opted out when they write again
 * (EC-J05): the opt-out list keeps a keyed hash for exactly this. Checked only for a contact
 * that has never been asked anything — in practice, a brand-new one.
 */
export async function honourStoredOptOut(
  tx: TenantTx,
  contact: Contact,
  input: { pepper: string; channelType: string },
): Promise<Contact> {
  if (contact.optedOutAt || contact.consentPromptedAt || contact.aiConsentAt) return contact;
  const [optedOut] = await tx
    .select({ id: optOuts.id })
    .from(optOuts)
    .where(
      eq(optOuts.identityHash, identityHash(input.pepper, input.channelType, contact.externalId)),
    );
  if (!optedOut) return contact;
  const [updated] = await tx
    .update(contacts)
    .set({ optedOutAt: new Date() })
    .where(eq(contacts.id, contact.id))
    .returning();
  return updated ?? contact;
}
