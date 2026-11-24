-- 0017_function_grants.sql
-- After merging Phases 3, 4 and 5: only the roles we name may run our functions.
--
-- PostgreSQL lets every role (PUBLIC) execute a new function. 0001 meant to stop that with
-- `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`, but a
-- per-schema default can only add to the global one, never take from it. So every function
-- since then has been executable by PUBLIC, and the `REVOKE ALL ... FROM replyo_ops` lines on
-- the lookups across accounts (0002, 0005–0009, 0011, 0016) had no effect: the ops role could
-- still call them. Found by track C (SECURITY.md §10). Design: D-009, D-039.

-- From now on, functions this role creates start without PUBLIC. The per-schema grant to
-- replyo_app and replyo_ops in 0001 still applies, and migrations still revoke ops by name.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- The functions made so far: PUBLIC loses them all. Extensions' functions (pgvector, pg_trgm)
-- are left alone; their operators need them.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proowner = current_user::regrole
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END
$$;
