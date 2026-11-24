/**
 * Connection details for integration tests. They use their own database (replyo_test)
 * on the same PostgreSQL as `docker compose`, and Redis database 15.
 *
 * Passwords come from the same variables docker compose uses (see .env.example), so tests
 * and the local stack always agree. CI sets them explicitly.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const host = env.TEST_DATABASE_HOST ?? '127.0.0.1';
const port = env.POSTGRES_PORT ?? '55432';
const secret = (name: string, fallback: string) => encodeURIComponent(env[name] ?? fallback);

export const TEST_DATABASE = 'replyo_test';

export const testUrls = {
  admin: `postgres://postgres:${secret('POSTGRES_ADMIN_PASSWORD', 'postgres_dev_only')}@${host}:${port}/postgres`,
  migrator: `postgres://replyo_migrator:${secret('REPLYO_MIGRATOR_DB_PASSWORD', 'migrator_dev_only')}@${host}:${port}/${TEST_DATABASE}`,
  app: `postgres://replyo_app:${secret('REPLYO_APP_DB_PASSWORD', 'app_role_dev_only')}@${host}:${port}/${TEST_DATABASE}`,
  ops: `postgres://replyo_ops:${secret('REPLYO_OPS_DB_PASSWORD', 'ops_role_dev_only')}@${host}:${port}/${TEST_DATABASE}`,
  adminInTestDb: `postgres://postgres:${secret('POSTGRES_ADMIN_PASSWORD', 'postgres_dev_only')}@${host}:${port}/${TEST_DATABASE}`,
};

export const TEST_REDIS_URL =
  env.TEST_REDIS_URL ?? `redis://${host}:${env.REDIS_PORT ?? '56379'}/15`;

export const quietLog = { info: () => undefined };
