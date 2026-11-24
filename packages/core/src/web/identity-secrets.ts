import { randomToken, type Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { and, desc, eq, gt, isNull, lt, or } from 'drizzle-orm';

const { identitySecrets } = schema;

/**
 * Identity secrets (D-062, SECURITY §6): the owner's server signs its logged-in users with one.
 * Envelope-encrypted and bound to its own row (D-044), shown to the owner once. Rotating keeps
 * the previous secret working for 10 minutes, so the owner's servers can switch without a gap.
 */

export const IDENTITY_SECRET_PREFIX = 'idsec_';
export const IDENTITY_SECRET_GRACE_MS = 10 * 60_000;

export const identitySecretContext = (id: string) => `identity_secrets.secret:${id}`;

export interface IdentitySecretInfo {
  id: string;
  /** `idsec_…x7Qa` */
  label: string;
  createdAt: Date;
  /** Null while it is the current secret. */
  expiresAt: Date | null;
  current: boolean;
}

const toInfo = (row: typeof identitySecrets.$inferSelect): IdentitySecretInfo => ({
  id: row.id,
  label: `${IDENTITY_SECRET_PREFIX}…${row.hint}`,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  current: row.expiresAt === null,
});

/**
 * Makes a new current secret; the previous one stays valid for `graceMs` (0: not at all). The
 * returned `secret` is the only time anyone sees it.
 */
export async function rotateIdentitySecret(
  db: Db,
  keyring: Keyring,
  tenantId: string,
  botId: string,
  options: { graceMs?: number } = {},
): Promise<{ secret: string; info: IdentitySecretInfo }> {
  const graceMs = Math.max(0, options.graceMs ?? IDENTITY_SECRET_GRACE_MS);
  const secret = `${IDENTITY_SECRET_PREFIX}${randomToken(32)}`;
  const id = uuidv7();
  const now = new Date();
  const row = await withTenant(db, tenantId, async (tx) => {
    // Long-expired secrets mean nothing any more: tidy them up.
    await tx
      .delete(identitySecrets)
      .where(
        and(
          eq(identitySecrets.botId, botId),
          lt(identitySecrets.expiresAt, new Date(now.getTime() - 24 * 3_600_000)),
        ),
      );
    await tx
      .update(identitySecrets)
      .set({ expiresAt: new Date(now.getTime() + graceMs) })
      .where(and(eq(identitySecrets.botId, botId), isNull(identitySecrets.expiresAt)));
    if (graceMs === 0) {
      // Rotating after a leak: every older secret stops working at once.
      await tx
        .update(identitySecrets)
        .set({ expiresAt: now })
        .where(and(eq(identitySecrets.botId, botId), gt(identitySecrets.expiresAt, now)));
    }
    const [inserted] = await tx
      .insert(identitySecrets)
      .values({
        id,
        tenantId,
        botId,
        secretCiphertext: keyring.seal(secret, identitySecretContext(id)),
        hint: secret.slice(-4),
      })
      .returning();
    return inserted!;
  });
  return { secret, info: toInfo(row) };
}

/** The bot's secrets that still work, newest first. */
export async function listIdentitySecrets(
  db: Db,
  tenantId: string,
  botId: string,
): Promise<IdentitySecretInfo[]> {
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(identitySecrets)
      .where(
        and(
          eq(identitySecrets.botId, botId),
          or(isNull(identitySecrets.expiresAt), gt(identitySecrets.expiresAt, new Date())),
        ),
      )
      .orderBy(desc(identitySecrets.createdAt)),
  );
  return rows.map(toInfo);
}

/** The plain secrets that may sign a token right now: the current one, and one in its grace period. */
export async function liveIdentitySecrets(
  tx: TenantTx,
  keyring: Keyring,
  botId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ id: identitySecrets.id, ciphertext: identitySecrets.secretCiphertext })
    .from(identitySecrets)
    .where(
      and(
        eq(identitySecrets.botId, botId),
        or(isNull(identitySecrets.expiresAt), gt(identitySecrets.expiresAt, new Date())),
      ),
    )
    .orderBy(desc(identitySecrets.createdAt))
    .limit(2);
  return rows.map((row) => keyring.open(row.ciphertext, identitySecretContext(row.id)));
}
