import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { z } from 'zod';

const { authUsers, memberships, tenants } = schema;

/**
 * Accounts and the people in them (ARCHITECTURE §8, §11): what someone may do, as opposed to
 * who they are (packages/auth). Memberships are tenant rows behind Row-Level Security; the one
 * look across accounts — "which accounts is this user in?" — goes through a narrow database
 * function, like the webhook lookups.
 */

export type Role = schema.Role;
export const ROLES = schema.ROLES;

export type AccountErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'forbidden'
  | 'last_owner'
  | 'already_member'
  | 'invitation_invalid'
  | 'email_mismatch';

/** A problem the person can act on. Messages are safe to show. */
export class AccountError extends Error {
  constructor(
    readonly code: AccountErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AccountError';
  }
}

export interface UserAccount {
  tenantId: string;
  name: string;
  role: Role;
  /** active, or suspended by Replyo's operators (D-109). */
  status: string;
  /** Set while the account waits to be deleted (D-108). */
  closesAt: Date | null;
}

/** The accounts a signed-in user belongs to (EC-I11). `userId` comes from the session only. */
export async function accountsOfUser(pool: pg.Pool, userId: string): Promise<UserAccount[]> {
  const { rows } = await pool.query<{
    tenant_id: string;
    name: string;
    role: Role;
    status: string;
    closes_at: Date | null;
  }>('SELECT tenant_id, name, role, status, closes_at FROM user_accounts($1)', [userId]);
  return rows.map((r) => ({
    tenantId: r.tenant_id,
    name: r.name,
    role: r.role,
    status: r.status,
    closesAt: r.closes_at,
  }));
}

/** The user's role in one account, read inside that account's RLS scope. */
export async function roleIn(db: Db, tenantId: string, userId: string): Promise<Role | undefined> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx.select({ role: memberships.role }).from(memberships).where(eq(memberships.userId, userId)),
  );
  return row?.role;
}

const timezone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'is not a time zone');

/** How long chats are kept (SECURITY.md §7.4): the business picks 3, 6, 12 or 24 months. */
export const RETENTION_CHOICES = [3, 6, 12, 24] as const;

const AccountInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    timezone,
    retentionMonths: z.union(RETENTION_CHOICES.map((n) => z.literal(n))),
  })
  .partial()
  .strict();

function parse<T extends z.ZodType>(type: T, input: unknown): z.output<T> {
  const result = type.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new AccountError(
      'invalid_input',
      `${issue?.path.join('.') || 'input'}: ${issue?.message ?? 'invalid'}`,
    );
  }
  return result.data;
}

export interface AccountSettings {
  id: string;
  name: string;
  timezone: string;
  retentionMonths: number;
}

const retentionOf = (settings: Record<string, unknown>) => {
  const months = Number(settings.retentionMonths);
  return Number.isInteger(months) && months > 0 ? months : 12;
};

/** A new account (a business, a creator or a team) with nobody in it yet. */
export async function createAccount(
  db: Db,
  input: { name: string; timezone?: string },
): Promise<AccountSettings> {
  const data = parse(AccountInput, input);
  if (!data.name) throw new AccountError('invalid_input', 'name: give the account a name');
  const id = uuidv7();
  return withTenant(db, id, async (tx) => {
    const [row] = await tx
      .insert(tenants)
      .values({ id, name: data.name!, timezone: data.timezone ?? 'Asia/Kolkata' })
      .returning();
    return { id, name: row!.name, timezone: row!.timezone, retentionMonths: 12 };
  });
}

export async function getAccountSettings(db: Db, tenantId: string): Promise<AccountSettings> {
  const [row] = await withTenant(db, tenantId, (tx) => tx.select().from(tenants));
  if (!row) throw new AccountError('not_found', 'No such account.');
  return {
    id: row.id,
    name: row.name,
    timezone: row.timezone,
    retentionMonths: retentionOf(row.settings),
  };
}

export async function updateAccountSettings(
  db: Db,
  tenantId: string,
  input: unknown,
): Promise<AccountSettings> {
  const data = parse(AccountInput, input);
  await withTenant(db, tenantId, async (tx) => {
    const [current] = await tx.select().from(tenants).for('update');
    if (!current) throw new AccountError('not_found', 'No such account.');
    await tx
      .update(tenants)
      .set({
        ...(data.name ? { name: data.name } : {}),
        ...(data.timezone ? { timezone: data.timezone } : {}),
        ...(data.retentionMonths
          ? { settings: { ...current.settings, retentionMonths: data.retentionMonths } }
          : {}),
      })
      .where(eq(tenants.id, tenantId));
  });
  return getAccountSettings(db, tenantId);
}

export interface Member {
  userId: string;
  name: string;
  email: string;
  role: Role;
  since: Date;
}

export async function listMembers(db: Db, tenantId: string): Promise<Member[]> {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select({
        userId: memberships.userId,
        name: authUsers.name,
        email: authUsers.email,
        role: memberships.role,
        since: memberships.createdAt,
      })
      .from(memberships)
      .innerJoin(authUsers, eq(authUsers.id, memberships.userId))
      .orderBy(memberships.createdAt),
  );
}

/** Adds someone to an account; an existing member keeps their role. */
export async function addMember(tx: TenantTx, tenantId: string, userId: string, role: Role) {
  await tx
    .insert(memberships)
    .values({ tenantId, userId, role })
    .onConflictDoNothing({ target: [memberships.tenantId, memberships.userId] });
}

/**
 * Who may change whom (ARCHITECTURE §11): owners anyone; admins only admins and agents, and
 * never into owners. An account always keeps at least one owner (EC-G15).
 */
async function guardChange(
  tx: TenantTx,
  input: { userId: string; actorRole: Role; newRole?: Role },
): Promise<Role> {
  // Lock the account's members, so two owners demoting each other can't both succeed.
  const members = await tx
    .select({ userId: memberships.userId, role: memberships.role })
    .from(memberships)
    .for('update');
  const target = members.find((m) => m.userId === input.userId);
  if (!target) throw new AccountError('not_found', 'That person is not in this account.');
  if (input.actorRole === 'agent')
    throw new AccountError('forbidden', 'Agents cannot manage the team.');
  if (input.actorRole === 'admin' && (target.role === 'owner' || input.newRole === 'owner')) {
    throw new AccountError('forbidden', 'Only an owner can change owners.');
  }
  const owners = members.filter((m) => m.role === 'owner').length;
  if (target.role === 'owner' && input.newRole !== 'owner' && owners <= 1) {
    throw new AccountError(
      'last_owner',
      'An account always needs an owner. Make someone else an owner first.',
    );
  }
  return target.role;
}

export async function changeRole(
  db: Db,
  tenantId: string,
  input: { userId: string; role: Role; actorRole: Role },
): Promise<{ from: Role; to: Role }> {
  const role = parse(z.enum(ROLES), input.role);
  return withTenant(db, tenantId, async (tx) => {
    const from = await guardChange(tx, { ...input, newRole: role });
    await tx.update(memberships).set({ role }).where(eq(memberships.userId, input.userId));
    return { from, to: role };
  });
}

/** Removes someone from an account. Their sessions there end too (the caller revokes them). */
export async function removeMember(
  db: Db,
  tenantId: string,
  input: { userId: string; actorRole: Role },
): Promise<Role> {
  return withTenant(db, tenantId, async (tx) => {
    const role = await guardChange(tx, input);
    await tx.delete(memberships).where(eq(memberships.userId, input.userId));
    return role;
  });
}

/** How many owners an account has (the command line warns before inviting a second). */
export async function ownerCount(db: Db, tenantId: string): Promise<number> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(memberships)
      .where(eq(memberships.role, 'owner')),
  );
  return row?.n ?? 0;
}
