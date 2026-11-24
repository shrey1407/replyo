-- 0001_foundations.sql
-- Phase 0: helper functions, the first tenant tables, Row-Level Security and grants.
--
-- Runs as replyo_migrator, which owns every table. Roles, the database and extensions
-- are created beforehand by `bootstrap` (packages/db/src/bootstrap.ts).
-- Design: ARCHITECTURE.md §8–9 · D-009 (RLS) · D-027 (UUIDv7) · D-039 (maintenance access).

-- ---------------------------------------------------------------------------
-- Privileges for everything the migrator creates from here on
-- ---------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO replyo_app, replyo_ops;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO replyo_app, replyo_ops;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO replyo_app, replyo_ops;

-- Created by the migration runner; readable so /readyz can check the schema version.
GRANT SELECT ON schema_migrations TO replyo_app, replyo_ops;

-- ---------------------------------------------------------------------------
-- Helper functions
-- ---------------------------------------------------------------------------

-- UUIDv7 (D-027). PostgreSQL 18 has uuidv7() built in; on 17 we take a random v4 UUID,
-- overwrite its first 48 bits with the Unix time in milliseconds, and set the version
-- bits to 0111. The app normally generates IDs itself; this default covers plain SQL.
CREATE FUNCTION uuid_v7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE AS $$
  SELECT encode(
           set_bit(
             set_bit(
               overlay(uuid_send(gen_random_uuid())
                       PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
                       FROM 1 FOR 6),
               52, 1),
             53, 1),
           'hex')::uuid
$$;

-- The business (tenant) for the current transaction. withTenant() sets it with
-- set_config(..., true), so it lasts for one transaction only. When nothing is set this
-- returns NULL, every policy comparison is NULL, and queries see zero rows (fail closed).
CREATE FUNCTION current_tenant_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE tenants (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  business_type text NOT NULL CHECK (business_type IN ('d2c', 'clinic', 'coaching', 'retail')),
  timezone      text NOT NULL DEFAULT 'Asia/Kolkata',
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE tenants IS 'One row per business using Replyo.';

CREATE TABLE channels (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  type         text NOT NULL CHECK (type IN ('whatsapp', 'telegram')),
  status       text NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'paused', 'error', 'disconnected')),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  -- Random routing key in webhook URLs (Telegram, bring-your-own WhatsApp). Never the token.
  webhook_key  text UNIQUE CHECK (webhook_key ~ '^[A-Za-z0-9_-]{22,64}$'),
  connected_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  -- Targets for composite foreign keys: children must belong to the same tenant,
  -- and channel-specific tables must point at a channel of the right type.
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, id, type)
);
COMMENT ON TABLE channels IS 'A connected WhatsApp number or Telegram bot (D-031).';

CREATE TABLE whatsapp_accounts (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL,
  channel_id       uuid NOT NULL UNIQUE,
  channel_type     text NOT NULL DEFAULT 'whatsapp' CHECK (channel_type = 'whatsapp'),
  -- Globally unique: one WhatsApp number can belong to only one business (EC-I13).
  phone_number_id  text NOT NULL UNIQUE,
  waba_id          text NOT NULL,
  display_phone    text NOT NULL,
  token_ciphertext bytea,
  key_version      integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, channel_id, channel_type)
    REFERENCES channels (tenant_id, id, type) ON DELETE CASCADE
);
COMMENT ON TABLE whatsapp_accounts IS 'WhatsApp details of a channel.';

CREATE TABLE telegram_bots (
  id                      uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id               uuid NOT NULL,
  channel_id              uuid NOT NULL UNIQUE,
  channel_type            text NOT NULL DEFAULT 'telegram' CHECK (channel_type = 'telegram'),
  -- Globally unique: one bot can belong to only one business (EC-N32).
  bot_user_id             bigint NOT NULL UNIQUE CHECK (bot_user_id > 0),
  username                text NOT NULL CHECK (username ~* '^[a-z][a-z0-9_]{1,28}bot$'),
  token_ciphertext        bytea,
  key_version             integer,
  secret_hash             bytea,
  prev_secret_hash        bytea,
  prev_secret_valid_until timestamptz,
  transport               text NOT NULL DEFAULT 'webhook' CHECK (transport IN ('webhook', 'polling')),
  poll_offset             bigint,
  last_drift_check_at     timestamptz,
  last_webhook_error      text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, channel_id, channel_type)
    REFERENCES channels (tenant_id, id, type) ON DELETE CASCADE
);
COMMENT ON TABLE telegram_bots IS 'Telegram details of a channel: one bot per business (D-032).';

CREATE TRIGGER tenants_set_updated_at BEFORE UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER channels_set_updated_at BEFORE UPDATE ON channels
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER whatsapp_accounts_set_updated_at BEFORE UPDATE ON whatsapp_accounts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER telegram_bots_set_updated_at BEFORE UPDATE ON telegram_bots
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Row-Level Security (D-009, D-039)
--
-- Every tenant table gets the same pattern:
--   ENABLE + FORCE   RLS applies to everyone, even the table owner.
--   tenant_isolation the app role sees and writes only the current tenant's rows.
--   maintenance_access  ops jobs and migrations see everything — an explicit,
--                    auditable policy instead of the BYPASSRLS superpower.
-- A schema test in CI fails if any table misses this (packages/db/test/rls.int.test.ts).
-- ---------------------------------------------------------------------------

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants TO replyo_app
  USING (id = current_tenant_id()) WITH CHECK (id = current_tenant_id());
CREATE POLICY maintenance_access ON tenants TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE channels FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON channels TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON channels TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE whatsapp_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON whatsapp_accounts TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON whatsapp_accounts TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE telegram_bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE telegram_bots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON telegram_bots TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON telegram_bots TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- Businesses are created by the app (sign-up) but only deleted by audited maintenance jobs.
REVOKE DELETE ON tenants FROM replyo_app;
