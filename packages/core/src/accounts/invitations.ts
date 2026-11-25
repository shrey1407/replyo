import { randomToken, sha256 } from '@replyo/crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import type pg from 'pg';
import { z } from 'zod';
import { AccountError, addMember, ROLES, type Role } from './members.js';

const { authUsers, invitations, memberships } = schema;

/**
 * Invitations (ARCHITECTURE §11): accounts grow by invitation until Phase 6's open sign-up.
 * The link carries a random secret; the table keeps only its SHA-256, like a reset token, so a
 * database reader can't join anyone's account. An invitation belongs to one email address
 * (EC-I10): a new person sets a password for exactly that address, and someone who already
 * has a login must be signed in as that address to accept.
 */

export type Invitation = typeof invitations.$inferSelect;

/** Invitation links work for a week. */
export const INVITATION_LIFETIME_MS = 7 * 24 * 3_600_000;

const Email = z.string().trim().toLowerCase().pipe(z.email('is not an email address').max(320));

const InviteInput = z.object({ email: Email, role: z.enum(ROLES) }).strict();

export function normalizeEmail(email: string): string {
  const parsed = Email.safeParse(email);
  if (!parsed.success) throw new AccountError('invalid_input', 'email: is not an email address');
  return parsed.data;
}

/**
 * A new invitation; an open one for the same address is replaced. Returns the link's secret,
 * which goes into the email and nowhere else.
 */
export async function createInvitation(
  db: Db,
  input: {
    tenantId: string;
    email: string;
    role: Role;
    invitedBy: string | null;
    /** The inviter's role: only owners may replace an open owner invitation. */
    actorRole?: Role;
    /**
     * Runs inside the transaction, after any open invitation to the same address is replaced:
     * the plan's room for people (D-111), checked where it can't race.
     */
    guard?: (tx: TenantTx) => Promise<void>;
  },
): Promise<{ invitation: Invitation; token: string; replaced: string[] }> {
  const parsed = InviteInput.safeParse({ email: input.email, role: input.role });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AccountError(
      'invalid_input',
      `${issue?.path.join('.') || 'input'}: ${issue?.message ?? 'invalid'}`,
    );
  }
  const { email, role } = parsed.data;
  const token = randomToken(32);
  const invitation = await withTenant(db, input.tenantId, async (tx) => {
    const [member] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .innerJoin(authUsers, eq(authUsers.id, memberships.userId))
      .where(eq(authUsers.email, email));
    if (member) throw new AccountError('already_member', 'That person is already in this account.');
    const open = and(
      eq(invitations.email, email),
      isNull(invitations.acceptedAt),
      isNull(invitations.revokedAt),
    );
    const existing = await tx
      .select({ id: invitations.id, role: invitations.role })
      .from(invitations)
      .where(open)
      .for('update');
    if (
      input.actorRole &&
      input.actorRole !== 'owner' &&
      existing.some((i) => i.role === 'owner')
    ) {
      throw new AccountError('forbidden', 'Only an owner can change an owner invitation.');
    }
    // Inviting again replaces the open invitation: its link stops working.
    await tx.update(invitations).set({ revokedAt: new Date() }).where(open);
    await input.guard?.(tx);
    const [row] = await tx
      .insert(invitations)
      .values({
        tenantId: input.tenantId,
        email,
        role,
        tokenHash: sha256(token),
        invitedBy: input.invitedBy,
        expiresAt: new Date(Date.now() + INVITATION_LIFETIME_MS),
      })
      .returning();
    return { row: row!, replaced: existing.map((i) => i.id) };
  });
  return { invitation: invitation.row, token, replaced: invitation.replaced };
}

/** Open invitations, newest first: not accepted, not revoked, not expired. */
export function listOpenInvitations(db: Db, tenantId: string): Promise<Invitation[]> {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(invitations)
      .where(
        and(
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
          gt(invitations.expiresAt, new Date()),
        ),
      )
      .orderBy(desc(invitations.createdAt)),
  );
}

export async function revokeInvitation(
  db: Db,
  tenantId: string,
  invitationId: string,
): Promise<Invitation> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .update(invitations)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(invitations.id, invitationId),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
        ),
      )
      .returning(),
  );
  if (!row) throw new AccountError('not_found', 'No such open invitation.');
  return row;
}

export interface FoundInvitation {
  tenantId: string;
  invitationId: string;
  accountName: string;
  email: string;
  role: Role;
  state: 'open' | 'expired' | 'used' | 'revoked';
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The invitation behind a link, found before anyone has signed in (a narrow lookup). */
export async function findInvitation(
  pool: pg.Pool,
  token: string,
): Promise<FoundInvitation | undefined> {
  if (!TOKEN.test(token)) return undefined;
  const { rows } = await pool.query<{
    tenant_id: string;
    invitation_id: string;
    account_name: string;
    email: string;
    role: Role;
    expires_at: Date;
    accepted_at: Date | null;
    revoked_at: Date | null;
  }>('SELECT * FROM resolve_invitation($1)', [sha256(token)]);
  const row = rows[0];
  if (!row) return undefined;
  return {
    tenantId: row.tenant_id,
    invitationId: row.invitation_id,
    accountName: row.account_name,
    email: row.email,
    role: row.role,
    state: row.accepted_at
      ? 'used'
      : row.revoked_at
        ? 'revoked'
        : row.expires_at.getTime() <= Date.now()
          ? 'expired'
          : 'open',
  };
}

/**
 * Turns an open invitation into a membership, once. Inside one transaction, with the
 * invitation locked: two clicks on the same link can't both succeed.
 */
export async function acceptInvitation(
  db: Db,
  input: { tenantId: string; invitationId: string; userId: string; email: string },
): Promise<Role> {
  return withTenant(db, input.tenantId, async (tx) => {
    const [invitation] = await tx
      .select()
      .from(invitations)
      .where(eq(invitations.id, input.invitationId))
      .for('update');
    if (
      !invitation ||
      invitation.acceptedAt ||
      invitation.revokedAt ||
      invitation.expiresAt.getTime() <= Date.now()
    ) {
      throw new AccountError('invitation_invalid', 'This invitation has expired or was used.');
    }
    if (invitation.email !== input.email.toLowerCase()) {
      throw new AccountError(
        'email_mismatch',
        `This invitation is for ${invitation.email}. Sign in with that address to accept it.`,
      );
    }
    await addMember(tx, input.tenantId, input.userId, invitation.role);
    await tx
      .update(invitations)
      .set({ acceptedAt: new Date(), acceptedBy: input.userId })
      .where(eq(invitations.id, invitation.id));
    return invitation.role;
  });
}
