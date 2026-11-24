-- 0012_sign_in_and_roles.sql
-- Phase 4, milestone 1: who can sign in to the dashboard, and what they may do there.
--
-- Two halves, on purpose (D-070):
--   * Who you are: the sign-in library's tables (Better Auth) — users, sessions, password
--     credentials and one-time tokens. Global tables: a person exists before any account does.
--   * What you may do: memberships, invitations and the audit log. Tenant tables behind
--     Row-Level Security, like everything else an account owns (D-009).
-- The only lookups across accounts are narrow SECURITY DEFINER functions, like the webhook
-- lookups: a signed-in user's own accounts, and an invitation found by its link's secret.
-- Design: ARCHITECTURE.md §8, §11 · D-019, D-070 – D-072.

-- ---------------------------------------------------------------------------
-- Who you are (global, no tenant)
-- ---------------------------------------------------------------------------
CREATE TABLE auth_users (
  id             uuid PRIMARY KEY DEFAULT uuid_v7(),
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  -- Stored lower-case, so one address is one person.
  email          text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 320),
  email_verified boolean NOT NULL DEFAULT false,
  image          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE auth_users IS 'People who can sign in to the dashboard (owners, admins, agents).';

CREATE TABLE auth_sessions (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id          uuid NOT NULL REFERENCES auth_users (id) ON DELETE CASCADE,
  -- The random value inside the signed, HttpOnly cookie.
  token            text NOT NULL UNIQUE,
  expires_at       timestamptz NOT NULL,
  ip_address       text,
  user_agent       text,
  -- The account this session works in (EC-I11). Only a pointer: every request checks the
  -- membership again, inside that account's Row-Level Security scope.
  active_tenant_id uuid REFERENCES tenants (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_sessions_user_idx ON auth_sessions (user_id);
COMMENT ON TABLE auth_sessions IS 'Server-side sessions: 24 h idle timeout, 14 days at most.';

CREATE TABLE auth_accounts (
  id                       uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id                  uuid NOT NULL REFERENCES auth_users (id) ON DELETE CASCADE,
  account_id               text NOT NULL,
  -- 'credential' for email and password; social sign-in could add more later.
  provider_id              text NOT NULL,
  access_token             text,
  refresh_token            text,
  id_token                 text,
  access_token_expires_at  timestamptz,
  refresh_token_expires_at timestamptz,
  scope                    text,
  -- A memory-hard hash (scrypt), never the password.
  password                 text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, account_id)
);
CREATE INDEX auth_accounts_user_idx ON auth_accounts (user_id);
COMMENT ON TABLE auth_accounts IS 'How a user signs in (password hash), in the sign-in library''s shape.';

-- One-time tokens (password resets): only a hash of the token is stored, and each expires.
CREATE TABLE auth_verifications (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  identifier text NOT NULL,
  value      text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_verifications_identifier_idx ON auth_verifications (identifier);

CREATE TRIGGER auth_users_set_updated_at BEFORE UPDATE ON auth_users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER auth_sessions_set_updated_at BEFORE UPDATE ON auth_sessions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER auth_accounts_set_updated_at BEFORE UPDATE ON auth_accounts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER auth_verifications_set_updated_at BEFORE UPDATE ON auth_verifications
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- What you may do (tenant tables, RLS)
-- ---------------------------------------------------------------------------
CREATE TABLE memberships (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES auth_users (id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('owner', 'admin', 'agent')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);
COMMENT ON TABLE memberships IS 'Who works in which account, and their role (ARCHITECTURE §11).';

-- Accounts are created by invitation until Phase 6's open sign-up. The link's secret is only
-- in the email; the table keeps its SHA-256 (like a password-reset token).
CREATE TABLE invitations (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  email       text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 320),
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'agent')),
  token_hash  bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  -- NULL when the command line sent it (the first owner of an account).
  invited_by  uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
-- At most one open invitation per address and account: inviting again replaces it.
CREATE UNIQUE INDEX invitations_one_open_per_email ON invitations (tenant_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- Who did what. Append-only for the app: it can add entries, never change or remove them.
-- Details hold IDs and field names, never message text or other personal data.
CREATE TABLE audit_logs (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- The dashboard user, or NULL for the system (a customer's request, the command line).
  actor_user_id uuid,
  action        text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  target_type   text,
  target_id     uuid,
  details       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(details) = 'object'),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_tenant_created_idx ON audit_logs (tenant_id, created_at DESC);

CREATE TRIGGER memberships_set_updated_at BEFORE UPDATE ON memberships
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memberships TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON memberships TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invitations TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON invitations TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_logs TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON audit_logs TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM replyo_app;

-- A deleted bot keeps its conversations until retention ends (EC-Q06): the row stays, paused
-- and hidden, its channels disconnected and its content removed.
ALTER TABLE bots ADD COLUMN deleted_at timestamptz;

-- ---------------------------------------------------------------------------
-- Narrow lookups across accounts (ARCHITECTURE §8, item 5)
-- ---------------------------------------------------------------------------

-- A signed-in user's own accounts, for the account switcher (EC-I11). Called only with the
-- user ID of the session, never one from a request.
CREATE FUNCTION user_accounts(p_user_id uuid)
RETURNS TABLE (tenant_id uuid, name text, role text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.name, m.role, t.status
    FROM memberships m
    JOIN tenants t ON t.id = m.tenant_id
   WHERE m.user_id = p_user_id
   ORDER BY t.name, t.id
$$;

-- An invitation found by its link's secret (hashed), before anyone has signed in.
CREATE FUNCTION resolve_invitation(p_token_hash bytea)
RETURNS TABLE (
  tenant_id uuid,
  invitation_id uuid,
  account_name text,
  email text,
  role text,
  expires_at timestamptz,
  accepted_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT i.tenant_id, i.id, t.name, i.email, i.role, i.expires_at, i.accepted_at, i.revoked_at
    FROM invitations i
    JOIN tenants t ON t.id = i.tenant_id
   WHERE i.token_hash = p_token_hash
$$;

-- Only the app role may call them. PostgreSQL lets every role (PUBLIC) execute a new function
-- unless that is revoked from PUBLIC itself, so revoke it there explicitly.
REVOKE ALL ON FUNCTION user_accounts(uuid) FROM PUBLIC, replyo_ops;
REVOKE ALL ON FUNCTION resolve_invitation(bytea) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION user_accounts(uuid) TO replyo_app;
GRANT EXECUTE ON FUNCTION resolve_invitation(bytea) TO replyo_app;
