/**
 * `pnpm replyo invite`, for the dashboard's own stack (stack.ts): the same command, pointed at
 * track C's database, with the link going to Mailpit (http://localhost:8025).
 *
 *   pnpm --filter @replyo/dashboard invite --email you@example.com --new-account "My Shop"
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { e2eEnv } from './env.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const run = spawnSync(
  process.execPath,
  ['--import', 'tsx', 'apps/migrate/src/index.ts', 'invite', ...process.argv.slice(2)],
  { cwd: root, env: e2eEnv(), stdio: 'inherit' },
);
process.exitCode = run.status ?? 1;
