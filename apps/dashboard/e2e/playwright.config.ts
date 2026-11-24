import { defineConfig, devices } from '@playwright/test';
import { E2E } from './env.js';

/**
 * End-to-end tests for the dashboard (Phase 4): a real browser against the real api, worker and
 * fake Telegram, on track C's own ports and database (stack.ts). Run with:
 *
 *   pnpm --filter @replyo/dashboard e2e
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: E2E.dashboardUrl,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: {
    // A fresh database each run, then the whole stack.
    // Runs from this folder (Playwright's default for a config's web server).
    command: 'node --import tsx stack.ts --fresh',
    url: E2E.dashboardUrl,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
