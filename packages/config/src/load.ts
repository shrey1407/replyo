import type { z } from 'zod';
import {
  baseSection,
  billingSection,
  cryptoSection,
  databaseSection,
  devBotsSection,
  httpSection,
  identitySection,
  llmSection,
  metaSection,
  migrateLlmSection,
  migrateExtrasSection,
  migrateSkillsSection,
  migrateRoleUrlsSection,
  migratorSection,
  mockChannelsSection,
  privacySection,
  redisSection,
  skillsSection,
  telegramSection,
  webChatSection,
  withEnvironmentRules,
  workerSection,
} from './schema.js';

type Env = Record<string, string | undefined>;

/** Lists every problem at once, by variable name, and never echoes a value. */
export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      [
        'Invalid configuration:',
        ...problems.map((problem) => `  - ${problem}`),
        'Every variable is documented in .env.example.',
      ].join('\n'),
    );
    this.name = 'ConfigError';
  }
}

function parse<T extends z.ZodType>(schema: T, env: Env): z.output<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => {
        const name = issue.path.length > 0 ? issue.path.join('.') : 'environment';
        return `${name} ${issue.message}`;
      }),
    );
  }
  return result.data;
}

const apiSchema = withEnvironmentRules(
  baseSection
    .extend(databaseSection.shape)
    .extend(redisSection.shape)
    .extend(httpSection.shape)
    // WhatsApp webhooks are proven with each business's app secret, stored encrypted (D-029).
    .extend(cryptoSection.shape)
    // The web chat (Phase 3): its notice links the privacy page, visitors' IPs are counted as
    // keyed hashes, and a bot check switches on under attack.
    .extend(privacySection.shape)
    .extend(identitySection.shape)
    .extend(webChatSection.shape),
);

const workerSchema = withEnvironmentRules(
  baseSection
    .extend(databaseSection.shape)
    .extend(redisSection.shape)
    .extend(telegramSection.shape)
    .extend(metaSection.shape)
    .extend(cryptoSection.shape)
    .extend(identitySection.shape)
    .extend(privacySection.shape)
    .extend(llmSection.shape)
    .extend(workerSection.shape)
    .extend(skillsSection.shape)
    // Deleting an account cancels what is left of its Razorpay subscription first (D-108).
    .extend(billingSection.shape),
);

const migrateSchema = withEnvironmentRules(
  baseSection
    .extend(migratorSection.shape)
    .extend(migrateRoleUrlsSection.shape)
    .extend(telegramSection.shape)
    .extend(metaSection.shape)
    .extend(devBotsSection.shape)
    .extend(migrateExtrasSection.shape)
    .extend(migrateLlmSection.shape)
    .extend(migrateSkillsSection.shape),
);

const mockChannelsSchema = withEnvironmentRules(baseSection.extend(mockChannelsSection.shape));

export type ApiConfig = z.output<typeof apiSchema>;
export type WorkerConfig = z.output<typeof workerSchema>;
export type MigrateConfig = z.output<typeof migrateSchema>;
export type MockChannelsConfig = z.output<typeof mockChannelsSchema>;

export const loadApiConfig = (env: Env = process.env): ApiConfig => parse(apiSchema, env);
export const loadWorkerConfig = (env: Env = process.env): WorkerConfig => parse(workerSchema, env);
export const loadMigrateConfig = (env: Env = process.env): MigrateConfig =>
  parse(migrateSchema, env);
export const loadMockChannelsConfig = (env: Env = process.env): MockChannelsConfig =>
  parse(mockChannelsSchema, env);

/** For process entry points: print the problems and exit instead of starting half-configured. */
export function loadOrExit<T>(load: () => T): T {
  try {
    return load();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}
