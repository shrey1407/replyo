import type { SendErrorClass } from '../index.js';
import { WhatsAppApiError, WhatsAppNetworkError } from './client.js';

/**
 * Retry or give up? (ARCHITECTURE §4.5). Matched on Meta's error code; the HTTP status is only
 * a fallback, as Meta asks. Codes checked 24 Nov 2026:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes
 * https://developers.facebook.com/docs/graph-api/guides/error-handling (4, 17, 341)
 * https://developers.facebook.com/docs/whatsapp/cloud-api/overview (pair rate limit: 1 message
 * per 6 s to one customer, bursts borrow from later)
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids (131062)
 */

/** Meta sends no Retry-After for these, so the waits are ours. */
export const WHATSAPP_RETRY_SECONDS = {
  /** 130429: over the number's throughput (80 msg/s by default). */
  throughput: 5,
  /** 131056: too many messages to one customer; Meta's pair limit is 1 per 6 s. */
  sameCustomer: 30,
  /** 4, 17, 341, 80007: the app's or account's API call limit. */
  apiCallLimit: 60,
  /** 131057: the account is in maintenance, e.g. a throughput upgrade (up to a minute). */
  maintenance: 60,
} as const;

type Rule = () => SendErrorClass;
const retry: Rule = () => ({ action: 'retry' });
const wait =
  (seconds: number): Rule =>
  () => ({ action: 'retry_after', seconds });
const giveUp =
  (reason: string): Rule =>
  () => ({ action: 'give_up', reason });
/** The whole number can't send until the owner acts: pause it and tell them. */
const pause =
  (reason: string): Rule =>
  () => ({ action: 'pause_channel', reason });

const RULES = new Map<number, Rule>([
  // Temporary problems at Meta.
  [1, retry],
  [2, retry],
  [131000, retry],
  [131016, retry],
  [133004, retry],

  // Slow down.
  [130429, wait(WHATSAPP_RETRY_SECONDS.throughput)],
  [131056, wait(WHATSAPP_RETRY_SECONDS.sameCustomer)],
  [4, wait(WHATSAPP_RETRY_SECONDS.apiCallLimit)],
  [17, wait(WHATSAPP_RETRY_SECONDS.apiCallLimit)],
  [341, wait(WHATSAPP_RETRY_SECONDS.apiCallLimit)],
  [80007, wait(WHATSAPP_RETRY_SECONDS.apiCallLimit)],
  [131057, wait(WHATSAPP_RETRY_SECONDS.maintenance)],

  // This message can't go out; retrying won't change that.
  [131047, giveUp('window_closed')], // more than 24 h since the customer last wrote
  [131026, giveUp('undeliverable')], // not on WhatsApp, old app, terms not accepted
  [131051, giveUp('unsupported_type')], // a bug on our side
  [100, giveUp('bad_request')], // invalid parameter: our bug
  [131008, giveUp('bad_request')], // required parameter missing
  [131009, giveUp('bad_request')], // parameter value not valid
  [135000, giveUp('bad_request')], // "unknown error with your request parameters"
  [131021, giveUp('bad_request')], // sender and recipient are the same number
  [131062, giveUp('bsuid_not_supported')], // this message can't be sent to a BSUID
  [131048, giveUp('spam_rate_limited')], // quality problem: alert
  [131049, giveUp('ecosystem_limited')], // Meta held it back ("healthy ecosystem engagement")
  [131066, giveUp('ecosystem_limited')], // 131049's successor from February 2027
  [131050, giveUp('marketing_opted_out')],
  [131052, giveUp('media_error')],
  [131053, giveUp('media_error')],
  [130497, giveUp('country_restricted')],
  [130472, giveUp('experiment_holdout')],

  // The number can't send at all.
  [0, pause('token_rejected')], // "unable to authenticate the app user"
  [190, pause('token_rejected')], // access token expired or invalid
  [3, pause('permission_denied')],
  [10, pause('permission_denied')],
  [131005, pause('permission_denied')],
  [368, pause('account_restricted')], // restricted or disabled for a policy violation
  [131031, pause('account_locked')],
  [131042, pause('payment_issue')], // no or failing payment method (EC-H10)
  [131045, pause('number_not_registered')],
  [133010, pause('number_not_registered')],
  [131037, pause('display_name_not_approved')],
]);

/**
 * The decision for a Meta error code, or undefined for a code we don't know. Also fits the
 * codes in `failed` status webhooks, where many send errors arrive instead.
 */
export function classifyWhatsAppErrorCode(code: number): SendErrorClass | undefined {
  const rule = RULES.get(code);
  if (rule) return rule();
  if (code >= 200 && code <= 299) return pause('permission_denied')(); // one code per permission
  if (code >= 132000 && code <= 132999) return giveUp('template_error')();
  return undefined;
}

export function classifyWhatsAppError(err: unknown): SendErrorClass {
  // Unknown whether Meta acted: a rare duplicate beats silence (D-006).
  if (err instanceof WhatsAppNetworkError) return retry();
  if (!(err instanceof WhatsAppApiError)) return retry();

  const byCode = err.code === undefined ? undefined : classifyWhatsAppErrorCode(err.code);
  if (byCode) return byCode;
  // No Graph error (a proxy's error page) or a code newer than this table.
  if (err.httpStatus >= 500) return retry();
  if (err.httpStatus === 429) return wait(WHATSAPP_RETRY_SECONDS.apiCallLimit)();
  if (err.httpStatus === 401) return pause('token_rejected')();
  // A 4xx won't change on retry, and after an unreadable 2xx Meta probably sent the message.
  return giveUp(err.code === undefined ? 'unexpected_response' : 'unknown_error')();
}
