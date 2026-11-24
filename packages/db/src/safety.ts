import type pg from 'pg';

export class UnsafeDatabaseRoleError extends Error {
  constructor(role: string, problems: readonly string[]) {
    super(
      `Refusing to start: database role "${role}" ${problems.join(', ')}. ` +
        'Row-Level Security would not protect tenants from each other. ' +
        'Connect the app with the replyo_app role.',
    );
    this.name = 'UnsafeDatabaseRoleError';
  }
}

interface RoleFacts {
  role: string;
  superuser: boolean;
  bypassrls: boolean;
  owns_tables: boolean;
  privileged_member: boolean;
}

/**
 * RLS silently stops protecting anything if the app connects as a superuser, a role with
 * BYPASSRLS, the table owner, or a role with maintenance access. A typo in DATABASE_URL
 * would do it. So the api and worker check their own role at startup and refuse to run
 * (D-039).
 */
export async function assertAppRoleSafe(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<RoleFacts>(`
    SELECT r.rolname AS role,
           r.rolsuper AS superuser,
           r.rolbypassrls AS bypassrls,
           EXISTS (
             SELECT 1 FROM pg_tables t
             WHERE t.schemaname = 'public' AND t.tableowner = r.rolname
           ) AS owns_tables,
           EXISTS (
             SELECT 1 FROM pg_roles p
             WHERE p.rolname IN ('replyo_migrator', 'replyo_ops')
               AND pg_has_role(r.oid, p.oid, 'MEMBER')
           ) AS privileged_member
    FROM pg_roles r
    WHERE r.rolname = current_user`);
  const facts = rows[0];
  if (!facts) throw new UnsafeDatabaseRoleError('unknown', ['could not be inspected']);

  const problems: string[] = [];
  if (facts.superuser) problems.push('is a superuser');
  if (facts.bypassrls) problems.push('has BYPASSRLS');
  if (facts.owns_tables) problems.push('owns the tables');
  if (facts.privileged_member) problems.push('has migrator or maintenance access');
  if (problems.length > 0) throw new UnsafeDatabaseRoleError(facts.role, problems);
}
