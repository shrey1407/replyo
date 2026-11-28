import { isUniqueViolation, schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { isUuid } from '@replyo/shared';
import { asc, count, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { auditIn } from '../accounts/audit.js';
import { InboxError } from './inbox.js';

const { authUsers, savedReplies } = schema;

/**
 * Saved replies (the inbox): answers the team writes once, each with a shortcut, and puts into
 * the reply box by typing "/" and the shortcut ("/refund"). One list per account, used in every
 * bot's chats. Owners and admins write them (replies:manage); everyone who works the inbox uses
 * them. Every change is in the audit log, naming the reply by its ID and shortcut — never its
 * text, like every audit entry.
 */

export const SAVED_REPLY_LIMITS = { shortcutMax: 30, bodyMax: 2_000, perAccount: 200 } as const;
/** What follows "/" in the reply box; the migration checks the same. */
export const SHORTCUT_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;

const fields = {
  // "/Refund " and "refund" are one shortcut: the "/" is how it's typed, not part of its name.
  shortcut: z
    .string()
    .trim()
    .overwrite((value) => value.replace(/^\/+/, ''))
    .toLowerCase()
    .regex(
      SHORTCUT_PATTERN,
      `use 1–${SAVED_REPLY_LIMITS.shortcutMax} lowercase letters, digits and hyphens, like refund-policy`,
    ),
  body: z
    .string()
    .overwrite((value) => value.replace(/\r\n?/g, '\n'))
    .trim()
    .min(1, 'write the reply')
    .max(SAVED_REPLY_LIMITS.bodyMax, `keep it to ${SAVED_REPLY_LIMITS.bodyMax} characters`),
};

/** A new saved reply: strict, so a request can't set anything the form doesn't offer (T-13). */
export const SavedReplyInput = z.object(fields).strict();
/** A change to one: its shortcut, its text, or both. */
export const SavedReplyChange = z
  .object(fields)
  .partial()
  .strict()
  .refine((change) => change.shortcut !== undefined || change.body !== undefined, {
    message: 'needs a new shortcut or text',
  });

export interface SavedReply {
  id: string;
  shortcut: string;
  body: string;
  /** Who wrote it or changed it last; null once they've left. */
  updatedBy: { id: string; name: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new InboxError('invalid_input', `${where}${issue?.message ?? 'invalid input'}`);
  }
  return result.data;
}

const taken = (shortcut: string) =>
  new InboxError('shortcut_taken', `There is already a saved reply called /${shortcut}.`);
const notFound = () => new InboxError('not_found', 'That saved reply was not found.');

async function select(tx: TenantTx, where?: SQL): Promise<SavedReply[]> {
  const rows = await tx
    .select({ reply: savedReplies, name: authUsers.name })
    .from(savedReplies)
    .leftJoin(authUsers, eq(authUsers.id, savedReplies.updatedBy))
    .where(where)
    .orderBy(asc(savedReplies.shortcut))
    .limit(SAVED_REPLY_LIMITS.perAccount);
  return rows.map(({ reply, name }) => ({
    id: reply.id,
    shortcut: reply.shortcut,
    body: reply.body,
    updatedBy: reply.updatedBy && name ? { id: reply.updatedBy, name } : null,
    createdAt: reply.createdAt,
    updatedAt: reply.updatedAt,
  }));
}

/** The account's saved replies, by shortcut. */
export function listSavedReplies(db: Db, tenantId: string): Promise<SavedReply[]> {
  return withTenant(db, tenantId, (tx) => select(tx));
}

export async function createSavedReply(
  db: Db,
  tenantId: string,
  input: { userId: string; reply: z.input<typeof SavedReplyInput> },
): Promise<SavedReply> {
  const reply = parse(SavedReplyInput, input.reply);
  try {
    return await withTenant(db, tenantId, async (tx) => {
      // One at a time per account (its row is the lock), so two can't both squeeze past the cap.
      await tx.execute(sql`SELECT 1 FROM tenants FOR UPDATE`);
      const [existing] = await tx.select({ n: count() }).from(savedReplies);
      if ((existing?.n ?? 0) >= SAVED_REPLY_LIMITS.perAccount) {
        throw new InboxError(
          'too_many',
          `An account can keep ${SAVED_REPLY_LIMITS.perAccount} saved replies. Delete one you no longer use first.`,
        );
      }
      const [row] = await tx
        .insert(savedReplies)
        .values({ tenantId, ...reply, updatedBy: input.userId })
        .returning({ id: savedReplies.id });
      await auditIn(tx, {
        tenantId,
        actorUserId: input.userId,
        action: 'saved_reply.created',
        targetType: 'saved_reply',
        targetId: row!.id,
        details: { shortcut: reply.shortcut },
      });
      return (await select(tx, eq(savedReplies.id, row!.id)))[0]!;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw taken(reply.shortcut);
    throw err;
  }
}

export async function updateSavedReply(
  db: Db,
  tenantId: string,
  input: { userId: string; id: string; change: z.input<typeof SavedReplyChange> },
): Promise<SavedReply> {
  if (!isUuid(input.id)) throw notFound();
  const change = parse(SavedReplyChange, input.change);
  try {
    return await withTenant(db, tenantId, async (tx) => {
      const [row] = await tx
        .update(savedReplies)
        .set({ ...change, updatedBy: input.userId })
        .where(eq(savedReplies.id, input.id))
        .returning({ id: savedReplies.id, shortcut: savedReplies.shortcut });
      if (!row) throw notFound();
      await auditIn(tx, {
        tenantId,
        actorUserId: input.userId,
        action: 'saved_reply.updated',
        targetType: 'saved_reply',
        targetId: row.id,
        details: { shortcut: row.shortcut, fields: Object.keys(change) },
      });
      return (await select(tx, eq(savedReplies.id, row.id)))[0]!;
    });
  } catch (err) {
    if (isUniqueViolation(err) && change.shortcut) throw taken(change.shortcut);
    throw err;
  }
}

export async function deleteSavedReply(
  db: Db,
  tenantId: string,
  input: { userId: string; id: string },
): Promise<void> {
  if (!isUuid(input.id)) throw notFound();
  await withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .delete(savedReplies)
      .where(eq(savedReplies.id, input.id))
      .returning({ id: savedReplies.id, shortcut: savedReplies.shortcut });
    if (!row) throw notFound();
    await auditIn(tx, {
      tenantId,
      actorUserId: input.userId,
      action: 'saved_reply.deleted',
      targetType: 'saved_reply',
      targetId: row.id,
      details: { shortcut: row.shortcut },
    });
  });
}
