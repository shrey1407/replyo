-- 0021_account_lifecycle.sql
-- Phase 6, step 1c: an account's life after sign-up (D-108, D-109).
--
--   * An owner can delete the account. It closes at once (its bots stop answering) and is
--     deleted for good 30 days later, unless an owner keeps it in the meantime.
--   * Replyo's operators can pause (suspend) an account from the command line. Every operator
--     command is written down in operator_actions, which nobody can change afterwards.
--   * An account that is suspended or closing answers no one: the public lookups below report
--     its bots as paused, so links, the bubble and chat API keys all stop together.

-- 'deleted' was planned as a state, but a deleted account is simply gone.
ALTER TABLE tenants DROP CONSTRAINT tenants_status_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_status_check CHECK (status IN ('active', 'suspended'));

ALTER TABLE tenants
  -- Why an operator paused it: shown to the account's team.
  ADD COLUMN suspended_reason   text CHECK (length(suspended_reason) BETWEEN 1 AND 500),
  -- Set while the account waits to be deleted: the moment it goes for good.
  ADD COLUMN closes_at          timestamptz,
  ADD COLUMN close_requested_by uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  ADD CONSTRAINT tenants_suspended_reason CHECK ((status = 'suspended') = (suspended_reason IS NOT NULL));

CREATE INDEX tenants_closes_at_idx ON tenants (closes_at) WHERE closes_at IS NOT NULL;

-- The public lookups (0007, 0011): a bot of an account that is suspended or closing is paused.
CREATE OR REPLACE FUNCTION resolve_bot_handle(p_handle text)
RETURNS TABLE (tenant_id uuid, bot_id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT b.tenant_id, b.id,
         CASE WHEN t.status <> 'active' OR t.closes_at IS NOT NULL THEN 'paused' ELSE b.status END
    FROM bots b
    JOIN tenants t ON t.id = b.tenant_id
   WHERE b.handle = p_handle
$$;

CREATE OR REPLACE FUNCTION resolve_api_key(p_key_hash bytea)
RETURNS TABLE (
  tenant_id uuid,
  bot_id uuid,
  key_id uuid,
  kind text,
  bot_status text,
  handle text,
  allowed_origins text[]
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT k.tenant_id, k.bot_id, k.id, k.kind,
         CASE WHEN t.status <> 'active' OR t.closes_at IS NOT NULL THEN 'paused' ELSE b.status END,
         b.handle, b.allowed_origins
    FROM api_keys k
    JOIN bots b ON b.tenant_id = k.tenant_id AND b.id = k.bot_id
    JOIN tenants t ON t.id = k.tenant_id
   WHERE k.key_hash = p_key_hash AND k.revoked_at IS NULL
$$;

-- A signed-in person's accounts, now with when a closing one goes (0012 returned four columns).
DROP FUNCTION user_accounts(uuid);
CREATE FUNCTION user_accounts(p_user_id uuid)
RETURNS TABLE (tenant_id uuid, name text, role text, status text, closes_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.name, m.role, t.status, t.closes_at
    FROM memberships m
    JOIN tenants t ON t.id = m.tenant_id
   WHERE m.user_id = p_user_id
   ORDER BY t.name, t.id
$$;
REVOKE ALL ON FUNCTION user_accounts(uuid) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION user_accounts(uuid) TO replyo_app;

-- The nightly job's only look across accounts for deleting: those whose 30 days are up.
CREATE FUNCTION accounts_due_to_close(p_now timestamptz)
RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id FROM tenants t WHERE t.closes_at <= p_now ORDER BY t.closes_at
$$;
REVOKE ALL ON FUNCTION accounts_due_to_close(timestamptz) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION accounts_due_to_close(timestamptz) TO replyo_app;

-- The app may not delete an account (0001: only audited maintenance may). This deletes one
-- only once its 30 days are up, so not even a bug or a stolen app connection can delete an
-- account early. Everything the account owns goes with it: every tenant table's foreign key
-- cascades from tenants.
CREATE FUNCTION delete_closed_account(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH gone AS (
    DELETE FROM tenants
     WHERE id = p_tenant_id AND closes_at IS NOT NULL AND closes_at <= now()
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM gone)
$$;
REVOKE ALL ON FUNCTION delete_closed_account(uuid) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION delete_closed_account(uuid) TO replyo_app;

-- What Replyo's operators did, with whom and why (D-109). Global (an account may be deleted
-- later; the record stays) and append-only: only the operator role may add to it, and nobody
-- through the app's roles may change or remove a line.
CREATE TABLE operator_actions (
  id             uuid PRIMARY KEY DEFAULT uuid_v7(),
  -- Who ran the command, as they named themselves (--as).
  operator       text NOT NULL CHECK (length(operator) BETWEEN 1 AND 100),
  action         text NOT NULL CHECK (length(action) BETWEEN 1 AND 64),
  -- Not tenant_id: a pointer to an account that may be deleted later, not a row of it.
  account_id     uuid,
  target_user_id uuid,
  reason         text CHECK (length(reason) <= 500),
  -- IDs and counts only, never content.
  details        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operator_actions_account_idx ON operator_actions (account_id, created_at);
COMMENT ON TABLE operator_actions IS 'Every operator command: who, what, which account, why. Append-only.';

REVOKE ALL ON operator_actions FROM replyo_app;
REVOKE UPDATE, DELETE, TRUNCATE ON operator_actions FROM replyo_ops;
