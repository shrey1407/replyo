import { isUuid } from '@replyo/shared';
import { sql } from 'drizzle-orm';
import type { Db } from './pool.js';

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];

declare const tenantScoped: unique symbol;

/**
 * A transaction whose tenant context is set. Repository functions accept only this
 * type, so the compiler stops any query from running without a tenant (ARCHITECTURE §8).
 */
export type TenantTx = Transaction & { readonly [tenantScoped]: true };

export class InvalidTenantIdError extends Error {
  constructor() {
    super('tenant id must be a UUID');
    this.name = 'InvalidTenantIdError';
  }
}

/**
 * Runs `fn` in a transaction scoped to one business. The tenant is set with
 * set_config(…, true) — the equivalent of SET LOCAL — so it ends with the transaction
 * and a pooled connection can never carry it into another request (EC-I04).
 */
export async function withTenant<T>(
  db: Db,
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  if (!isUuid(tenantId)) throw new InvalidTenantIdError();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx as TenantTx);
  });
}
