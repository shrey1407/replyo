import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Two suites (D-026):
// - unit: pure logic, no services needed.
// - integration: real PostgreSQL and Redis (docker compose locally, service containers in CI).
export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['{apps,packages}/*/test/**/*.test.ts', 'plugins/test/**/*.test.ts'],
          exclude: [
            '**/*.int.test.ts',
            '**/node_modules/**',
            // The developer kit runs in browsers: its own project, below.
            'packages/client/**',
            'packages/react/**',
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['{apps,packages}/*/test/**/*.int.test.ts'],
          globalSetup: ['./test/global-setup.ts'],
          fileParallelism: false,
          testTimeout: 20_000,
          hookTimeout: 60_000,
        },
      },
      {
        // The developer kit (Phase 3): @replyo/client and @replyo/react in a browser-like DOM.
        extends: true,
        test: {
          name: 'kit',
          include: ['packages/{client,react}/test/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
        },
        // The kit is tested from source: no build needed first.
        resolve: {
          alias: {
            '@replyo/client': fileURLToPath(
              new URL('./packages/client/src/index.ts', import.meta.url),
            ),
          },
        },
      },
    ],
  },
});
