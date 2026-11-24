-- 0007_bots.sql
-- Phase 2, milestone 1: accounts with many bots (D-051). A tenant is now an account; each bot
-- has its own type, settings and channels, and the AI reads the bot, not the account.
-- Every Phase 1 business becomes an account with one bot whose ID is the account's own ID, so
-- the migration is deterministic and nothing built so far breaks.
-- Design: ARCHITECTURE.md §8, §9 · D-050, D-051.

CREATE TABLE bots (
  id                         uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id                  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name                       text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  -- Public: the bot's shareable link (Phase 3). Unique across Replyo.
  handle                     text NOT NULL UNIQUE
                             CHECK (handle ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  template                   text NOT NULL CHECK (template IN ('qa', 'support', 'leads', 'custom')),
  description                text CHECK (length(description) <= 2000),
  instructions               text CHECK (length(instructions) <= 2000),
  tone                       text CHECK (length(tone) <= 200),
  -- auto: reply in the person's language; or always one language.
  language                   text NOT NULL DEFAULT 'auto' CHECK (language IN ('auto', 'en', 'hi')),
  greeting                   text CHECK (length(greeting) <= 500),
  -- How to reach the owner, shared when the bot can't help (and has no handoff).
  fallback_contact           text CHECK (length(fallback_contact) <= 300),
  -- Answer only from the bot's own content (every type but start-from-scratch, D-050).
  grounded                   boolean NOT NULL DEFAULT true,
  skills                     jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(skills) = 'object'),
  health_topics              boolean NOT NULL DEFAULT false,
  appearance                 jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(appearance) = 'object'),
  allowed_origins            text[] NOT NULL DEFAULT '{}',
  identity_secret_ciphertext bytea,
  key_version                integer,
  daily_budget_micro_usd     bigint NOT NULL DEFAULT 2000000 CHECK (daily_budget_micro_usd >= 0),
  status                     text NOT NULL DEFAULT 'live' CHECK (status IN ('draft', 'live', 'paused')),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TRIGGER bots_set_updated_at BEFORE UPDATE ON bots
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE bots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bots TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON bots TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- One bot per Phase 1 business, carrying over what the business type and settings said.
INSERT INTO bots (id, tenant_id, name, handle, template, description, instructions, tone,
                  grounded, skills, health_topics)
SELECT t.id,
       t.id,
       left(t.name, 80),
       coalesce(nullif(left(trim(both '-' from regexp_replace(lower(t.name), '[^a-z0-9]+', '-', 'g')), 30), ''), 'bot')
         || '-' || left(replace(t.id::text, '-', ''), 8),
       CASE WHEN t.business_type IN ('clinic', 'coaching') THEN 'qa' ELSE 'support' END,
       t.settings ->> 'description',
       t.settings ->> 'aiInstructions',
       t.settings ->> 'tone',
       true,
       CASE WHEN t.business_type IN ('clinic', 'coaching') THEN '{}'::jsonb
            ELSE '{"handoff": true, "tickets": true, "orders": true}'::jsonb END,
       t.business_type = 'clinic'
FROM tenants t;

UPDATE tenants SET settings = settings - 'description' - 'tone' - 'aiInstructions';
ALTER TABLE tenants DROP COLUMN business_type;

-- Every channel belongs to one bot.
ALTER TABLE channels ADD COLUMN bot_id uuid;
UPDATE channels SET bot_id = tenant_id;
ALTER TABLE channels ALTER COLUMN bot_id SET NOT NULL,
  ADD FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id);
CREATE INDEX channels_bot_idx ON channels (tenant_id, bot_id);

-- One live channel of each type per bot (it was per business).
DROP INDEX channels_one_live_per_type;
CREATE UNIQUE INDEX channels_one_live_per_bot_and_type ON channels (bot_id, type)
  WHERE status <> 'disconnected';

-- Conversations carry their bot, for filters (copied from the channel).
ALTER TABLE conversations ADD COLUMN bot_id uuid;
UPDATE conversations c SET bot_id = ch.bot_id FROM channels ch WHERE ch.id = c.channel_id;
ALTER TABLE conversations ALTER COLUMN bot_id SET NOT NULL,
  ADD FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id);

-- AI costs are counted per bot (the budget, Phase 2).
ALTER TABLE llm_runs ADD COLUMN bot_id uuid;
UPDATE llm_runs r SET bot_id = c.bot_id FROM conversations c WHERE c.id = r.conversation_id;
ALTER TABLE llm_runs ADD FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id)
  ON DELETE SET NULL (bot_id);
CREATE INDEX llm_runs_bot_created_idx ON llm_runs (tenant_id, bot_id, created_at);

-- The only bot lookup before an account is known, like the webhook lookups (0002, 0006): the
-- account behind a public handle (shareable links in Phase 3, the admin CLI now).
CREATE FUNCTION resolve_bot_handle(p_handle text)
RETURNS TABLE (tenant_id uuid, bot_id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT b.tenant_id, b.id, b.status FROM bots b WHERE b.handle = p_handle
$$;

REVOKE ALL ON FUNCTION resolve_bot_handle(text) FROM replyo_ops;

