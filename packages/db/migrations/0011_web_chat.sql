-- 0011_web_chat.sql
-- Phase 3, milestone 1: the web becomes a third channel (ARCHITECTURE §18.10). Websites, the
-- shareable link, the React kit and servers all talk to one chat API. A bot gets API keys
-- (publishable for browsers, secret for servers), identity secrets that sign its logged-in
-- users, and web sessions.
-- Design: ARCHITECTURE.md §18.10 · D-047, D-052, D-060 – D-066.

-- ---------------------------------------------------------------------------
-- The web joins WhatsApp and Telegram. A bot's web channel is created by its first chat, and
-- the opt-out list keeps web visitors who sent STOP.
-- ---------------------------------------------------------------------------
ALTER TABLE channels DROP CONSTRAINT channels_type_check,
  ADD CONSTRAINT channels_type_check CHECK (type IN ('whatsapp', 'telegram', 'web'));
ALTER TABLE opt_outs DROP CONSTRAINT opt_outs_channel_type_check,
  ADD CONSTRAINT opt_outs_channel_type_check
    CHECK (channel_type IN ('whatsapp', 'telegram', 'web'));

-- Where a bot's chat may run: origins such as https://shop.example or https://*.shop.example.
-- They end up in a Content-Security-Policy header (frame-ancestors), so the database refuses
-- anything else, whatever code path wrote it.
CREATE FUNCTION web_origins_valid(p_origins text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(cardinality(p_origins), 0) <= 20
     AND coalesce(bool_and(o ~ '^https?://(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$'), true)
    FROM unnest(p_origins) AS o
$$;
ALTER TABLE bots ADD CONSTRAINT bots_allowed_origins_valid CHECK (web_origins_valid(allowed_origins));

-- Identity secrets get their own table (below): a bot can have two during a rotation.
ALTER TABLE bots DROP COLUMN identity_secret_ciphertext, DROP COLUMN key_version;

-- ---------------------------------------------------------------------------
-- API keys (D-061). Publishable keys (pk_…) sit in web pages and can only start chats with
-- their bot; secret keys (sk_…) are for servers. A request finds its key by the key's SHA-256;
-- a secret key is never stored, so it's shown once. A publishable key is public, so it is kept
-- as well, for the snippet the dashboard shows (Phase 4).
-- ---------------------------------------------------------------------------
CREATE TABLE api_keys (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id          uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('publishable', 'secret')),
  name            text CHECK (length(name) BETWEEN 1 AND 80),
  key_hash        bytea NOT NULL UNIQUE CHECK (length(key_hash) = 32),
  publishable_key text UNIQUE CHECK (publishable_key ~ '^pk_[A-Za-z0-9_-]{32}$'),
  -- The key's last characters, to tell keys apart in a list: sk_…x7Qa.
  hint            text NOT NULL CHECK (length(hint) BETWEEN 1 AND 8),
  last_used_at    timestamptz,
  -- A secret key arrived from a browser (T-42): refused, and flagged for the owner.
  leaked_at       timestamptz,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'publishable') = (publishable_key IS NOT NULL))
);
CREATE INDEX api_keys_bot_idx ON api_keys (tenant_id, bot_id);

-- ---------------------------------------------------------------------------
-- Identity secrets (D-062): the owner's server signs its logged-in users' identity tokens
-- with one. Envelope-encrypted and bound to its row (D-044). After a rotation the previous
-- secret keeps working until expires_at (10 minutes), so the owner's servers can switch over.
-- ---------------------------------------------------------------------------
CREATE TABLE identity_secrets (
  id                uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id            uuid NOT NULL,
  secret_ciphertext bytea NOT NULL,
  hint              text NOT NULL CHECK (length(hint) BETWEEN 1 AND 8),
  -- NULL while it is the bot's current secret.
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX identity_secrets_bot_idx ON identity_secrets (tenant_id, bot_id);
CREATE UNIQUE INDEX identity_secrets_one_current ON identity_secrets (bot_id)
  WHERE expires_at IS NULL;

-- ---------------------------------------------------------------------------
-- Web sessions (D-063): a visitor's or a logged-in user's chat with one bot. The token is
-- random and only its SHA-256 is kept. A session belongs to the place it started from (a
-- browser's Origin, or none for apps and servers), and dies with the key that started it.
-- ---------------------------------------------------------------------------
CREATE TABLE web_sessions (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id          uuid NOT NULL,
  channel_id      uuid NOT NULL,
  contact_id      uuid NOT NULL,
  conversation_id uuid NOT NULL,
  token_hash      bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  -- NULL: started from Replyo's own pages (the shareable link).
  api_key_id      uuid,
  origin          text CHECK (length(origin) <= 300),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, api_key_id) REFERENCES api_keys (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX web_sessions_contact_idx ON web_sessions (tenant_id, contact_id, expires_at);

CREATE TRIGGER api_keys_set_updated_at BEFORE UPDATE ON api_keys
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Row-Level Security: the same pattern as 0001 (D-009, D-039)
-- ---------------------------------------------------------------------------
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON api_keys TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE identity_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity_secrets TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON identity_secrets TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE web_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_sessions TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON web_sessions TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Narrow lookups before the account is known, like the webhook lookups (0002, 0006): they
-- return only what the chat API needs to go on, and only the app role may call them.
-- ---------------------------------------------------------------------------

-- A live API key → its bot, and where the bot's chat may run.
CREATE FUNCTION resolve_api_key(p_key_hash bytea)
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
  SELECT k.tenant_id, k.bot_id, k.id, k.kind, b.status, b.handle, b.allowed_origins
  FROM api_keys k
  JOIN bots b ON b.tenant_id = k.tenant_id AND b.id = k.bot_id
  WHERE k.key_hash = p_key_hash AND k.revoked_at IS NULL
$$;

-- A live session → whose chat it is. Expired, revoked, and started by a revoked key: none.
CREATE FUNCTION resolve_web_session(p_token_hash bytea)
RETURNS TABLE (
  tenant_id uuid,
  session_id uuid,
  bot_id uuid,
  channel_id uuid,
  contact_id uuid,
  conversation_id uuid,
  api_key_id uuid,
  origin text,
  expires_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.tenant_id, s.id, s.bot_id, s.channel_id, s.contact_id, s.conversation_id,
         s.api_key_id, s.origin, s.expires_at
  FROM web_sessions s
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now()
    AND (s.api_key_id IS NULL OR EXISTS (
      SELECT 1 FROM api_keys k WHERE k.id = s.api_key_id AND k.revoked_at IS NULL))
$$;

REVOKE ALL ON FUNCTION resolve_api_key(bytea) FROM replyo_ops;
REVOKE ALL ON FUNCTION resolve_web_session(bytea) FROM replyo_ops;
