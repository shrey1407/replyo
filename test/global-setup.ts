import { bootstrap, credentialsFromUrl, migrate } from '../packages/db/src/index.js';
import { quietLog, TEST_DATABASE, testUrls } from './support.js';

/** Runs once before the integration suite: roles, test database, extensions, migrations. */
export default async function setup(): Promise<void> {
  try {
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
