import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, desc, eq, lt } from 'drizzle-orm';

const { auditLogs, authUsers } = schema;

/**
 * The audit log (SECURITY.md §5): who did what in an account. The app role can add entries but
 * never change or delete them (migration: REVOKE UPDATE, DELETE). Entries name things by ID and
 * say which fields changed — never message text, tokens or other personal data.
 */

export type AuditAction =
  | 'account.created'
  | 'account.updated'
  // Phase 6, D-108, D-109: everything exported, a deletion set or called off, and Replyo's
  // operators pausing the account (actor null: "Replyo").
  | 'account.exported'
  | 'account.close_scheduled'
  | 'account.kept'
  | 'account.suspended'
  | 'account.unsuspended'
  // Billing (D-110): switching plans and cancelling, by an owner who confirmed it's them.
  | 'billing.plan_changed'
  | 'billing.cancelled'
  | 'member.invited'
  | 'member.joined'
  | 'member.role_changed'
  | 'member.removed'
  | 'invitation.revoked'
  | 'bot.created'
  | 'bot.updated'
  | 'bot.deleted'
  | 'content.added'
  | 'content.resynced'
  | 'content.removed'
  | 'gap.answered'
  | 'gap.dismissed'
  | 'channel.connected'
  | 'channel.disconnected'
  | 'contact.exported'
  | 'contact.erase_requested'
  | 'contact.erased'
  // Publishing on the web (Phase 4, with the Phase 3 kit).
  | 'web.updated'
  | 'api_key.created'
  | 'api_key.revoked'
  | 'identity_secret.rotated'
  // The inbox's saved replies (owners and admins): named by shortcut, never their text.
  | 'saved_reply.created'
  | 'saved_reply.updated'
  | 'saved_reply.deleted'
  // Bookings (docs/BOOKINGS.md §7): named by ID and status, never the customer.
  | 'booking_settings.updated'
  | 'booking_resource.created'
  | 'booking_resource.updated'
  | 'booking_resource.archived'
  | 'booking_service.created'
  | 'booking_service.updated'
  | 'booking_service.archived'
  | 'booking.created'
  | 'booking_block.created'
  | 'booking.cancelled'
  | 'booking.approved'
  | 'booking.declined'
  | 'booking.marked'
  // Milestone 2 (§14): the account's own Razorpay (the masked key id only), and refunds.
  | 'booking_payments.connected'
  | 'booking_payments.disconnected'
  | 'booking.refunded'
  // Milestone 3 (§15): the account's WhatsApp templates for bookings, named by purpose, with
  // the template's name and language (Meta's identifiers, nothing personal).
  | 'booking_templates.updated';

/** Small, flat facts: IDs, field names, counts. */
export type AuditDetails = Record<string, string | number | boolean | null | string[]>;

export interface AuditEntry {
  tenantId: string;
  /** The dashboard user; null for the system (a customer's own request, the command line). */
  actorUserId: string | null;
  action: AuditAction;
  targetType?: string;
  targetId?: string;
  details?: AuditDetails;
}

const row = (entry: AuditEntry) => ({
  tenantId: entry.tenantId,
  actorUserId: entry.actorUserId,
  action: entry.action,
  targetType: entry.targetType ?? null,
  targetId: entry.targetId ?? null,
  details: entry.details ?? {},
});

/** Adds an entry inside a transaction that is already scoped to the account. */
export async function auditIn(tx: TenantTx, entry: AuditEntry): Promise<void> {
  await tx.insert(auditLogs).values(row(entry));
}

export async function recordAudit(db: Db, entry: AuditEntry): Promise<void> {
  await withTenant(db, entry.tenantId, (tx) => auditIn(tx, entry));
}

export interface AuditView {
  id: string;
  action: string;
  actor: { userId: string; name: string } | null;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
  at: Date;
}

/** Newest first, 50 at a time; `before` is the last entry's ID from the previous page. */
export async function listAudit(
  db: Db,
  tenantId: string,
  options: { before?: string; limit?: number } = {},
): Promise<AuditView[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        id: auditLogs.id,
        action: auditLogs.action,
        actorUserId: auditLogs.actorUserId,
        actorName: authUsers.name,
        targetType: auditLogs.targetType,
        targetId: auditLogs.targetId,
        details: auditLogs.details,
        at: auditLogs.createdAt,
      })
      .from(auditLogs)
      .leftJoin(authUsers, eq(authUsers.id, auditLogs.actorUserId))
      // UUIDv7 IDs sort by time, so the ID is the cursor.
      .where(options.before ? and(lt(auditLogs.id, options.before)) : undefined)
      .orderBy(desc(auditLogs.id))
      .limit(limit),
  );
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    actor: r.actorUserId ? { userId: r.actorUserId, name: r.actorName ?? 'A removed user' } : null,
    targetType: r.targetType,
    targetId: r.targetId,
    details: r.details,
    at: r.at,
  }));
}
