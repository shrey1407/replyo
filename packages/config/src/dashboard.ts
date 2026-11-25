import type { z } from 'zod';
import { ConfigError } from './load.js';
import {
  authSection,
  baseSection,
  billingSection,
  cryptoSection,
  dashboardSection,
  DEV_AUTH_SECRET,
  httpSection,
  identitySection,
  mailSection,
  metaSection,
  privacySection,
  telegramSection,
  webChatSection,
  withEnvironmentRules,
} from './schema.js';

/**
 * The dashboard's own settings (Phase 4). The api loads them next to its own (loadApiConfig),
 * so the dashboard's variables stay in one place; the command line loads only the email part.
 */

type Env = Record<string, string | undefined>;

function dashboardRules<T extends z.ZodType<Record<string, unknown>>>(schema: T) {
  return schema.superRefine((env, ctx) => {
    const fail = (key: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [key], message });
    // Billing is all or nothing: a key without its secret, or no webhook secret, is a mistake.
    const billing = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'];
    const set = billing.filter((key) => env[key] !== undefined);
    if (set.length > 0 && set.length < billing.length) {
      for (const key of billing.filter((k) => !set.includes(k))) {
        fail(key, 'is needed too: set all three Razorpay values, or none');
      }
    }
    if (env.NODE_ENV !== 'production') return;
    if (
      typeof env.RAZORPAY_API_BASE_URL === 'string' &&
      !env.RAZORPAY_API_BASE_URL.startsWith('https://')
    ) {
      fail('RAZORPAY_API_BASE_URL', 'must be https in production');
    }
    if (env.AUTH_SECRET === DEV_AUTH_SECRET) fail('AUTH_SECRET', 'is the public development value');
    if (typeof env.DASHBOARD_URL === 'string' && !env.DASHBOARD_URL.startsWith('https://')) {
      fail('DASHBOARD_URL', 'must be https in production');
    }
  });
}

const dashboardSchema = dashboardRules(
  withEnvironmentRules(
    baseSection
      .extend(httpSection.shape)
      .extend(authSection.shape)
      .extend(mailSection.shape)
      .extend(dashboardSection.shape)
      // Erasure records keep keyed hashes of a person's IDs (D-018).
      .extend(identitySection.shape)
      // Each bot's privacy page, and the links to it (D-037, EC-J14).
      .extend(privacySection.shape)
      // Connecting Telegram and WhatsApp from the builder (D-029, D-032).
      .extend(telegramSection.shape)
      .extend(metaSection.shape)
      .extend(cryptoSection.shape)
      // Open sign-up's bot check, the same Turnstile keys as the web chat's (Phase 6).
      .extend(webChatSection.pick({ TURNSTILE_SITE_KEY: true, TURNSTILE_SECRET_KEY: true }).shape)
      // Plans and billing, Razorpay test mode only (Phase 6, D-110).
      .extend(billingSection.shape),
  ),
);

const mailSchema = withEnvironmentRules(
  baseSection
    .extend(mailSection.shape)
    .extend(dashboardSection.pick({ DASHBOARD_URL: true }).shape),
);

export type DashboardConfig = z.output<typeof dashboardSchema>;
export type MailConfig = z.output<typeof mailSchema>;

function parse<T extends z.ZodType>(schema: T, env: Env): z.output<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map(
        (issue) =>
          `${issue.path.length > 0 ? issue.path.join('.') : 'environment'} ${issue.message}`,
      ),
    );
  }
  return result.data;
}

export const loadDashboardConfig = (env: Env = process.env): DashboardConfig =>
  parse(dashboardSchema, env);

/** For the command line's `invite`: where to send email, and where its links point. */
export const loadMailConfig = (env: Env = process.env): MailConfig => parse(mailSchema, env);
