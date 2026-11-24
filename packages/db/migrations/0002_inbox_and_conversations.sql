-- 0002_inbox_and_conversations.sql
-- Phase 1, milestone 1: the raw inbox, contacts, conversations, messages, button nonces,
-- the opt-out list, and the narrow lookups the webhook and the poller need.
-- Design: ARCHITECTURE.md §2–4, §9, §18 · D-003, D-005, D-016, D-037, D-043.

-- One poller per bot in local development (ARCHITECTURE §18.4).
ALTER TABLE telegram_bots
  ADD COLUMN poll_lease_owner text,
  ADD COLUMN poll_lease_expires_at timestamptz;

-- A business has at most one live channel of each type; replacing a bot disconnects the old one.
CREATE UNIQUE INDEX channels_one_live_per_type ON channels (tenant_id, type)
  WHERE status <> 'disconnected';

-- ---------------------------------------------------------------------------
-- Raw inbox (D-003). Tenant-scoped like everything else (D-043): the channel, and so the
-- business, is known before an event is saved.
-- ---------------------------------------------------------------------------
CREATE TABLE webhook_events (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  channel_id   uuid NOT NULL,
  -- Telegram: tg:<channel_id>:<update_id>. A redelivery is a no-op (D-005).
  dedup_key    text NOT NULL UNIQUE,
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'received'
                 CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  last_error   text,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX webhook_events_pending_idx ON webhook_events (received_at) WHERE status = 'received';
COMMENT ON TABLE webhook_events IS 'Raw provider events, saved before acknowledging. Kept 14 days.';

-- ---------------------------------------------------------------------------
-- Customers, conversations and messages
-- ---------------------------------------------------------------------------
CREATE TABLE contacts (
  id                     uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id              uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  channel_id             uuid NOT NULL,
  -- WhatsApp wa_id or Telegram user ID.
  external_id            text NOT NULL,
  display_name           text,
  username               text,
  language_code          text,
  -- WhatsApp: always; Telegram: only once the customer shares it (D-036, Phase 2).
  phone_e164             text,
  phone_hash             bytea,
  phone_verified_at      timestamptz,
  opted_out_at           timestamptz,
  blocked_at             timestamptz,
  ai_consent_at          timestamptz,
  consent_notice_version integer,
  consent_prompted_at    timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, channel_id, external_id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE conversations (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL,
  contact_id       uuid NOT NULL,
  external_chat_id text NOT NULL,
  -- Telegram deep-link payload (t.me/ShopBot?start=diwali_ad); never shown to the AI.
  source           text CHECK (source ~ '^[A-Za-z0-9_-]{1,64}$'),
  mode             text NOT NULL DEFAULT 'ai' CHECK (mode IN ('ai', 'human')),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  last_inbound_at  timestamptz,
  last_message_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, contact_id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE messages (
  id                  uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id     uuid NOT NULL,
  channel_id          uuid NOT NULL,
  direction           text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  author              text NOT NULL CHECK (author IN ('customer', 'ai', 'agent', 'system')),
  -- compliance messages (opt-out confirmations) are sent even to opted-out customers.
  purpose             text NOT NULL DEFAULT 'conversation'
                        CHECK (purpose IN ('conversation', 'notice', 'compliance', 'command')),
  kind                text NOT NULL DEFAULT 'text',
  text                text,
  -- Inbound: media references, forwarded flag. Outbound: buttons.
  payload             jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- WhatsApp wamid, or Telegram <chat_id>:<message_id>. Unique per channel (D-005).
  provider_message_id text,
  provider_timestamp  timestamptz,
  status              text NOT NULL CHECK (status IN (
                        'received', 'queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'cancelled')),
  -- The event that caused an outbound message: a retried event job re-queues its sends.
  source_event_id     uuid,
  attempts            integer NOT NULL DEFAULT 0,
  error_code          text,
  edited_at           timestamptz,
  sent_at             timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel_id, provider_message_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE,
  -- Inbound messages are always 'received'; outbound never are.
  CHECK ((direction = 'inbound') = (status = 'received'))
);
CREATE INDEX messages_conversation_idx ON messages (tenant_id, conversation_id, created_at);
CREATE INDEX messages_unsent_idx ON messages (created_at) WHERE status IN ('queued', 'sending');
CREATE INDEX messages_source_event_idx ON messages (source_event_id) WHERE source_event_id IS NOT NULL;

-- Buttons waiting for a tap. Button data carries only v1:<action>:<nonce> (EC-N34).
CREATE TABLE pending_actions (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  contact_id uuid NOT NULL,
  action     text NOT NULL CHECK (action IN ('consent', 'handoff', 'erase')),
  nonce      text NOT NULL UNIQUE CHECK (nonce ~ '^[A-Za-z0-9_-]{22,43}$'),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id) ON DELETE CASCADE
);

-- Survives erasure: a keyed hash, so we keep honouring the opt-out (D-018).
CREATE TABLE opt_outs (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  channel_type  text NOT NULL CHECK (channel_type IN ('whatsapp', 'telegram')),
  identity_hash bytea NOT NULL,
  opted_out_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, identity_hash)
);

CREATE TRIGGER contacts_set_updated_at BEFORE UPDATE ON contacts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER conversations_set_updated_at BEFORE UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER messages_set_updated_at BEFORE UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Row-Level Security: the same pattern as 0001 (D-009, D-039)
-- ---------------------------------------------------------------------------
ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_events TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON webhook_events TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contacts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON contacts TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON contacts TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON conversations TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON conversations TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON messages TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON messages TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE pending_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pending_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pending_actions TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON pending_actions TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE opt_outs ENABLE ROW LEVEL SECURITY;
ALTER TABLE opt_outs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON opt_outs TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON opt_outs TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Narrow lookups before the tenant is known (ARCHITECTURE §8, item 5).
-- SECURITY DEFINER: they run as the migrator, return only what the caller needs, and
-- only the app role may call them.
-- ---------------------------------------------------------------------------

-- Webhook routing: URL key → business, channel and the secret hashes to check.
CREATE FUNCTION resolve_telegram_webhook(p_key text)
RETURNS TABLE (
  tenant_id uuid,
  channel_id uuid,
  channel_status text,
  secret_hash bytea,
  prev_secret_hash bytea,
  prev_secret_valid_until timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.tenant_id, c.id, c.status, b.secret_hash, b.prev_secret_hash, b.prev_secret_valid_until
  FROM channels c
  JOIN telegram_bots b ON b.channel_id = c.id
  WHERE c.webhook_key = p_key AND c.type = 'telegram'
$$;

-- Local development: which bots to long-poll (ARCHITECTURE §18.4).
CREATE FUNCTION polling_telegram_channels()
RETURNS TABLE (tenant_id uuid, channel_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.tenant_id, c.id
  FROM channels c
  JOIN telegram_bots b ON b.channel_id = c.id
  WHERE c.type = 'telegram' AND c.status = 'active' AND b.transport = 'polling'
$$;

REVOKE ALL ON FUNCTION resolve_telegram_webhook(text) FROM replyo_ops;
REVOKE ALL ON FUNCTION polling_telegram_channels() FROM replyo_ops;
