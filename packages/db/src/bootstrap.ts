import pg from 'pg';

/**
 * One-time database setup that needs admin rights (D-041): the three roles, the database
 * and the extensions. Kept apart from `migrate`, so routine deploys never hold admin
 * credentials. Safe to run again: it only creates what's missing and re-syncs passwords.
 */

/** Fixed names: the RLS policies in the migrations refer to them. */
export const DB_ROLES = {
  migrator: 'replyo_migrator',
  app: 'replyo_app',
  ops: 'replyo_ops',
} as const;

export interface RoleCredentials {
  user: string;
  password: string;
}

export interface BootstrapOptions {
  /** Superuser (local) or master user (RDS), connected to a maintenance database. */
  adminUrl: string;
  database: string;
  roles: Record<keyof typeof DB_ROLES, RoleCredentials>;
  log: { info(obj: object, msg?: string): void };
}

/** Splits a postgres:// URL into the parts bootstrap needs. */
export function credentialsFromUrl(url: string): RoleCredentials & { database: string } {
  const parsed = new URL(url);
  return {
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
  };
}

const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export async function bootstrap({
  adminUrl,
  database,
  roles,
  log,
}: BootstrapOptions): Promise<void> {
  if (!DATABASE_NAME.test(database)) throw new Error('bootstrap: invalid database name');
  for (const key of Object.keys(DB_ROLES) as (keyof typeof DB_ROLES)[]) {
    if (roles[key].user !== DB_ROLES[key]) {
      throw new Error(`bootstrap: the ${key} role must be named ${DB_ROLES[key]}`);
    }
    if (roles[key].password.length < 12) {
      throw new Error(`bootstrap: the ${key} role password must be at least 12 characters`);
    }
  }

  const admin = new pg.Client({ connectionString: adminUrl, application_name: 'replyo-bootstrap' });
  await admin.connect();
  try {
    for (const { user, password } of Object.values(roles)) {
      const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [user]);
      // CREATE/ALTER ROLE can't take bind parameters, so values are escaped explicitly.
      const attributes =
        `LOGIN PASSWORD ${admin.escapeLiteral(password)} ` +
        'NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION';
      await admin.query(
        exists.rowCount
          ? `ALTER ROLE ${admin.escapeIdentifier(user)} WITH ${attributes}`
          : `CREATE ROLE ${admin.escapeIdentifier(user)} ${attributes}`,
      );
      log.info({ role: user }, exists.rowCount ? 'role updated' : 'role created');
    }

    const db = admin.escapeIdentifier(database);
    const migrator = admin.escapeIdentifier(DB_ROLES.migrator);
    const dbExists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    if (!dbExists.rowCount) {
      await admin.query(`CREATE DATABASE ${db} OWNER ${migrator} ENCODING 'UTF8'`);
      log.info({ database }, 'database created');
    } else {
      await admin.query(`ALTER DATABASE ${db} OWNER TO ${migrator}`);
    }
    await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await admin.query(
      `GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${admin.escapeIdentifier(DB_ROLES.app)}, ` +
        `${admin.escapeIdentifier(DB_ROLES.ops)}`,
    );
  } finally {
    await admin.end();
  }

  // Extensions are created inside the target database, still with admin rights.
  const target = new URL(adminUrl);
  target.pathname = `/${database}`;
  const inDb = new pg.Client({
    connectionString: target.toString(),
    application_name: 'replyo-bootstrap',
  });
  await inDb.connect();
  try {
    await inDb.query('CREATE EXTENSION IF NOT EXISTS vector');
    await inDb.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    // Bookings (migration 0029): "no two bookings of one resource overlap" is an exclusion
    // constraint, which compares the account and resource IDs with = inside a GiST index.
    await inDb.query('CREATE EXTENSION IF NOT EXISTS btree_gist');
    // PostgreSQL 15+ already denies CREATE on public to everyone but the owner; be explicit.
    await inDb.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await inDb.query(
      `GRANT USAGE ON SCHEMA public TO ${inDb.escapeIdentifier(DB_ROLES.app)}, ` +
        `${inDb.escapeIdentifier(DB_ROLES.ops)}`,
    );
    log.info({ database }, 'extensions and schema privileges ready');
  } finally {
    await inDb.end();
  }
}
