import { bootstrap, createPool, credentialsFromUrl, migrate } from '../packages/db/src/index.js';
import { quietLog, TEST_DATABASE, testUrls } from './support.js';

/**
 * Runs once before the integration suite: a fresh test database, roles, extensions,
 * migrations. Fresh every run: tests leave accounts behind, and jobs that walk every account
 * (the retention purge, the skills' minute job) got slower run after run until they timed out.
 * The database is this checkout's own (test/support.ts), so no one else's is touched.
 */
export default async function setup(): Promise<void> {
  try {
    // The name is made from the folder (test/support.ts): letters, digits and underscores.
    if (!/^[a-z0-9_]{1,63}$/.test(TEST_DATABASE)) throw new Error(`odd test database name`);
    const admin = createPool(testUrls.admin, {
      applicationName: 'test-setup',
      max: 1,
      onError: () => undefined,
    });
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${TEST_DATABASE}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
    await bootstrap({
      adminUrl: testUrls.admin,
      database: TEST_DATABASE,
      roles: {
        migrator: credentialsFromUrl(testUrls.migrator),
        app: credentialsFromUrl(testUrls.app),
        ops: credentialsFromUrl(testUrls.ops),
      },
      log: quietLog,
    });
    await migrate(testUrls.migrator, { log: quietLog });
  } catch (err) {
    throw new Error(
      'Integration tests need PostgreSQL. Start it with: docker compose up -d postgres redis',
      { cause: err },
    );
  }
}
