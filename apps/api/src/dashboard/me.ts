import type { AuthSession, AuthUser } from '@replyo/auth';
import { accountsOfUser, cachedPlans, entitlementsIn } from '@replyo/core';
import { withTenant } from '@replyo/db';
import { ROLE_PERMISSIONS } from './access.js';
import type { DashboardContext } from './context.js';

/**
 * Everything the dashboard needs to start: who you are, your accounts, the CSRF token. Sent
 * after signing in, and again whenever the session is replaced (a new password, two-step
 * sign-in turned on or off), since the CSRF token belongs to the session.
 */
export function createMe(ctx: Pick<DashboardContext, 'pool' | 'access' | 'db'>) {
  const { pool, access, db } = ctx;
  return async function me(user: AuthUser, session: AuthSession) {
    const accounts = await accountsOfUser(pool, user.id);
    let activeId = session.activeTenantId;
    if (activeId && !accounts.some((a) => a.tenantId === activeId)) {
      await access.setActiveAccount(session.id, null);
      activeId = null;
    }
    if (!activeId && accounts.length === 1) {
      // One account: no need to ask.
      activeId = accounts[0]!.tenantId;
      await access.setActiveAccount(session.id, activeId);
    }
    const active = accounts.find((a) => a.tenantId === activeId);
    // The plan's standing, for the banners every page shows (D-111): a trial running out, a
    // failed payment, a lapsed plan. The plans are read first: inside the account's
    // transaction, a second connection from the pool could wait on a full pool forever.
    const plans = active ? await cachedPlans(db) : [];
    const standing = active
      ? await withTenant(db, active.tenantId, (tx) => entitlementsIn(tx, plans))
      : null;
    return {
      user: { id: user.id, name: user.name, email: user.email, twoStep: user.twoStep },
      accounts: accounts.map((a) => ({ id: a.tenantId, name: a.name, role: a.role })),
      account: active
        ? {
            id: active.tenantId,
            name: active.name,
            role: active.role,
            permissions: ROLE_PERMISSIONS[active.role],
            // Suspended by Replyo, or waiting to be deleted (D-108, D-109): every page says so.
            status: active.status,
            closesAt: active.closesAt,
            billing: standing && {
              state: standing.billing.billingState,
              lapsed: standing.lapsed,
              planName: standing.plan.name,
              trialEndsAt: standing.billing.trialEndsAt,
              graceUntil: standing.billing.graceUntil,
            },
          }
        : null,
      csrfToken: access.csrfTokenFor(session.id),
    };
  };
}

export type MeFn = ReturnType<typeof createMe>;
