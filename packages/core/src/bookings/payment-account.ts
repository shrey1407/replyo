import { randomToken, type Keyring } from '@replyo/crypto';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { uuidv7 } from '@replyo/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  createRazorpayPaymentsClient,
  RazorpayError,
  type RazorpayPaymentsClient,
} from '../billing/razorpay.js';

const { bookingPaymentAccounts, bookingPayments, bookings } = schema;

/**
 * The business's own Razorpay account (docs/BOOKINGS.md §11): where a booking's advance is paid.
 * The money goes to the business, never to Replyo. An owner or admin types the key id, the key
 * secret and the webhook secret once; they are checked with one harmless call to Razorpay, then
 * sealed with the keyring and bound to this row (D-044, like an order connector's secret), and
 * never shown again. Test mode only (D-111): a live key is refused here and by the database.
 */

export const paymentSecretContext = (accountId: string, which: 'key_secret' | 'webhook_secret') =>
  `booking_payment_accounts.${which}:${accountId}`;

/** What the payment code reaches beyond the database. */
export interface PaymentServices {
  /** Seals and opens the account's secrets (ENCRYPTION_KEYS). */
  keyring?: Keyring;
  /** https://api.razorpay.com, or the fake in apps/mock-channels. */
  razorpayBaseUrl?: string;
  /** Per call to Razorpay; a chat's tool has 5 s in all, so it asks for less. */
  timeoutMs?: number;
}

export type PaymentAccountErrorCode =
  | 'invalid_input'
  | 'live_keys'
  | 'keys_rejected'
  | 'razorpay_unreachable'
  | 'not_configured'
  | 'payments_pending';

/** A problem the owner can fix. Messages are safe to show: they never hold a secret. */
export class PaymentAccountError extends Error {
  constructor(
    readonly code: PaymentAccountErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PaymentAccountError';
  }
}

/** The API's status for each refusal (docs/BOOKINGS.md §14). */
export const PAYMENT_ACCOUNT_ERROR_STATUS: Record<PaymentAccountErrorCode, number> = {
  invalid_input: 400,
  live_keys: 422,
  keys_rejected: 422,
  razorpay_unreachable: 502,
  not_configured: 503,
  payments_pending: 409,
};

/** PUT /api/booking-payments. */
export const PaymentAccountInput = z
  .object({
    keyId: z.string().trim().min(1, 'the key id from Razorpay').max(60),
    keySecret: z.string().trim().min(8, 'the key secret from Razorpay').max(200),
    webhookSecret: z.string().trim().min(8, 'a webhook secret of at least 8 characters').max(200),
  })
  .strict();

const TEST_KEY = /^rzp_test_[A-Za-z0-9]{6,40}$/;

/** What the dashboard shows (§14): never a secret, and the key id masked. */
export interface PaymentAccountView {
  connected: boolean;
  provider: 'razorpay';
  /** "rzp_test_••••7890": enough to tell two keys apart. */
  keyId: string | null;
  mode: 'test';
  status: 'ok' | 'failing' | null;
  lastError: string | null;
  /** Where Razorpay's webhooks go: the owner pastes it into Razorpay's dashboard. */
  webhookUrl: string | null;
  connectedAt: Date | null;
}

export const maskKeyId = (keyId: string) => `rzp_test_••••${keyId.slice(-4)}`;

/** The account's webhook address: the api's own, and the account's public ID (never the tenant). */
export const paymentWebhookUrl = (apiBaseUrl: string, publicId: string) =>
  `${apiBaseUrl.replace(/\/+$/, '')}/webhooks/razorpay/bookings/${publicId}`;

type AccountRow = typeof bookingPaymentAccounts.$inferSelect;

function viewOf(row: AccountRow | undefined, apiBaseUrl: string): PaymentAccountView {
  if (!row) {
    return {
      connected: false,
      provider: 'razorpay',
      keyId: null,
      mode: 'test',
      status: null,
      lastError: null,
      webhookUrl: null,
      connectedAt: null,
    };
  }
  return {
    connected: true,
    provider: row.provider,
    keyId: maskKeyId(row.keyId),
    mode: row.mode,
    status: row.status,
    lastError: row.lastError,
    webhookUrl: paymentWebhookUrl(apiBaseUrl, row.publicId),
    connectedAt: row.connectedAt,
  };
}

export async function paymentAccountView(
  db: Db,
  tenantId: string,
  apiBaseUrl: string,
): Promise<PaymentAccountView> {
  const [row] = await withTenant(db, tenantId, (tx) => tx.select().from(bookingPaymentAccounts));
  return viewOf(row, apiBaseUrl);
}

function clientFor(services: PaymentServices, keyId: string, keySecret: string) {
  if (!services.razorpayBaseUrl) {
    throw new PaymentAccountError('not_configured', 'Payments are not set up on this server.');
  }
  return createRazorpayPaymentsClient({
    baseUrl: services.razorpayBaseUrl,
    keyId,
    keySecret,
    ...(services.timeoutMs ? { timeoutMs: services.timeoutMs } : {}),
  });
}

/**
 * Connects the account's Razorpay, or replaces its keys (the webhook address stays the same).
 * The keys must work before anything is saved.
 */
export async function connectPaymentAccount(
  db: Db,
  tenantId: string,
  input: unknown,
  options: { services: PaymentServices; userId: string | null; apiBaseUrl: string },
): Promise<PaymentAccountView> {
  const parsed = PaymentAccountInput.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new PaymentAccountError('invalid_input', `${where}${issue?.message ?? 'invalid input'}`);
  }
  const { keyId, keySecret, webhookSecret } = parsed.data;
  if (keyId.startsWith('rzp_live_')) {
    throw new PaymentAccountError(
      'live_keys',
      'That is a live key. Replyo takes test-mode keys only (rzp_test_…): it never takes real money.',
    );
  }
  if (!TEST_KEY.test(keyId)) {
    throw new PaymentAccountError(
      'invalid_input',
      'keyId: a Razorpay test key id starts with rzp_test_.',
    );
  }
  const { keyring } = options.services;
  if (!keyring) {
    throw new PaymentAccountError('not_configured', 'Connecting Razorpay needs ENCRYPTION_KEYS.');
  }
  try {
    await clientFor(options.services, keyId, keySecret).checkKeys();
  } catch (err) {
    if (!(err instanceof RazorpayError)) throw err;
    if (err.status === 0 || err.status >= 500) {
      throw new PaymentAccountError(
        'razorpay_unreachable',
        "Razorpay couldn't be reached to check the keys. Try again in a minute.",
      );
    }
    throw new PaymentAccountError(
      'keys_rejected',
      "Razorpay didn't accept that key id and secret. Copy them again from Razorpay's dashboard (Settings → API keys, in test mode).",
    );
  }
  return withTenant(db, tenantId, async (tx) => {
    const [existing] = await tx.select().from(bookingPaymentAccounts).for('update');
    // The same row (and webhook address) when the keys are replaced. A new row's ID is made
    // here: the secrets are sealed against it before the row exists.
    const id = existing?.id ?? uuidv7();
    const sealed = {
      keyId,
      keySecretCiphertext: keyring.seal(keySecret, paymentSecretContext(id, 'key_secret')),
      webhookSecretCiphertext: keyring.seal(
        webhookSecret,
        paymentSecretContext(id, 'webhook_secret'),
      ),
      keyVersion: keyring.currentVersion,
      status: 'ok' as const,
      lastError: null,
      connectedBy: options.userId,
      connectedAt: new Date(),
    };
    const [row] = existing
      ? await tx
          .update(bookingPaymentAccounts)
          .set(sealed)
          .where(eq(bookingPaymentAccounts.id, id))
          .returning()
      : await tx
          .insert(bookingPaymentAccounts)
          .values({ id, tenantId, publicId: randomToken(24), ...sealed })
          .returning();
    return viewOf(row, options.apiBaseUrl);
  });
}

/**
 * Disconnects (§14): services with an advance stop taking chat bookings. Refused while a link
 * waits to be paid or a refund is still on its way: those need the keys.
 */
export async function disconnectPaymentAccount(
  db: Db,
  tenantId: string,
  apiBaseUrl: string,
): Promise<PaymentAccountView> {
  return withTenant(db, tenantId, async (tx) => {
    const [account] = await tx.select().from(bookingPaymentAccounts).for('update');
    if (!account) return viewOf(undefined, apiBaseUrl);
    const [waiting] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.status, 'pending_payment'))
      .limit(1);
    const [refunding] = await tx
      .select({ id: bookingPayments.id })
      .from(bookingPayments)
      .where(eq(bookingPayments.status, 'refund_pending'))
      .limit(1);
    if (waiting || refunding) {
      throw new PaymentAccountError(
        'payments_pending',
        waiting
          ? 'A customer is paying an advance right now. Wait until the payment links run out (at most a day), or cancel those bookings, then disconnect.'
          : 'A refund is still on its way through Razorpay. Wait a few minutes, then disconnect.',
      );
    }
    await tx.delete(bookingPaymentAccounts).where(eq(bookingPaymentAccounts.id, account.id));
    return viewOf(undefined, apiBaseUrl);
  });
}

export interface OpenedPaymentAccount {
  account: AccountRow;
  client: RazorpayPaymentsClient;
  /** The webhook secret, opened only for the signature check. */
  webhookSecret(): string;
}

/**
 * The account's Razorpay, ready to call, inside the account's transaction (no call is made
 * here). Undefined when nothing is connected, or this server can't open the keys.
 */
export async function openPaymentAccount(
  tx: TenantTx,
  services: PaymentServices,
): Promise<OpenedPaymentAccount | undefined> {
  const [account] = await tx.select().from(bookingPaymentAccounts);
  const { keyring } = services;
  if (!account || !keyring || !services.razorpayBaseUrl) return undefined;
  const keySecret = keyring.open(
    account.keySecretCiphertext,
    paymentSecretContext(account.id, 'key_secret'),
  );
  return {
    account,
    client: clientFor(services, account.keyId, keySecret),
    webhookSecret: () =>
      keyring.open(
        account.webhookSecretCiphertext,
        paymentSecretContext(account.id, 'webhook_secret'),
      ),
  };
}

/** Whether chat bookings with an advance can be taken now: connected, and not refused. */
export async function paymentsReady(tx: TenantTx): Promise<boolean> {
  const [account] = await tx
    .select({ id: bookingPaymentAccounts.id })
    .from(bookingPaymentAccounts)
    .where(eq(bookingPaymentAccounts.status, 'ok'));
  return account !== undefined;
}

/**
 * Razorpay refused the keys (revoked or regenerated): advances stop until an owner connects
 * again, and the dashboard says why. A blip (no answer, a 5xx) changes nothing.
 */
export async function markPaymentsFailing(
  db: Db,
  tenantId: string,
  err: unknown,
): Promise<boolean> {
  if (!(err instanceof RazorpayError) || (err.status !== 401 && err.status !== 403)) return false;
  // One account per tenant: the transaction's scope is the row.
  await withTenant(db, tenantId, (tx) =>
    tx.update(bookingPaymentAccounts).set({
      status: 'failing',
      lastError: 'Razorpay refused the keys. Connect them again on the Bookings tab.',
    }),
  );
  return true;
}
