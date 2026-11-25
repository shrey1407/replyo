-- 0023_insights_and_costs.sql
-- Phase 6, step 3: insights and costs (D-112, D-113).
--
--   * The AI's topic for each customer message (its understand step already names one), for
--     "top questions".
--   * 👍/👎 on AI answers, from the web chat.
--   * Nightly rollups — one row per conversation and day, one row of costs per day, bot and
--     app — read together with a live "today". They hold numbers only, so a chat deleted later
--     (retention, erasure) leaves its numbers behind, without anything that names anyone.
--   * WhatsApp's prices as a dated list in rupees, set by an operator from Meta's rate card:
--     Meta tells us, per message, whether it was charged and in which category.
--   * Which usage emails (80 % and 100 % of a budget or a plan) went out, so each goes once.

ALTER TABLE messages ADD COLUMN topic text CHECK (length(topic) BETWEEN 1 AND 100);
-- Insights read a period of an account's messages.
CREATE INDEX messages_tenant_created_idx ON messages (tenant_id, created_at);
-- For foreign keys that carry the account (the codebase's rule: composite keys with tenant_id).
ALTER TABLE messages ADD CONSTRAINT messages_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE message_feedback (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  message_id uuid NOT NULL,
  rating     text NOT NULL CHECK (rating IN ('up', 'down')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- One rating per answer: rating again replaces it.
  UNIQUE (tenant_id, message_id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages (tenant_id, id) ON DELETE CASCADE
);
CREATE TRIGGER message_feedback_set_updated_at BEFORE UPDATE ON message_feedback
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One row per conversation per day it had a customer message (days in the account's time
-- zone). Rebuilt each night for the days since the last run; today is computed live.
CREATE TABLE conversation_facts (
  id                     uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id              uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- Null once the chat itself is deleted: the numbers stay, naming no one.
  conversation_id        uuid,
  day                    date NOT NULL,
  bot_id                 uuid,
  channel_type           text NOT NULL CHECK (channel_type IN ('telegram', 'whatsapp', 'web')),
  first_customer_at      timestamptz NOT NULL,
  -- From the day's first customer message to the first reply after it, that day.
  first_reply_seconds    numeric(12, 3) CHECK (first_reply_seconds >= 0),
  ai_replies             integer NOT NULL DEFAULT 0 CHECK (ai_replies >= 0),
  agent_replies          integer NOT NULL DEFAULT 0 CHECK (agent_replies >= 0),
  handed_off             boolean NOT NULL DEFAULT false,
  -- From a handoff that day to the person taking it.
  pickup_seconds         numeric(12, 3) CHECK (pickup_seconds >= 0),
  computed_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, conversation_id, day),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE SET NULL (conversation_id)
);
CREATE INDEX conversation_facts_day_idx ON conversation_facts (tenant_id, day);

-- Costs per day, bot and app (channel_type 'none': reading content, no chat).
CREATE TABLE daily_costs (
  id             uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  day            date NOT NULL,
  bot_id         uuid,
  channel_type   text NOT NULL CHECK (channel_type IN ('telegram', 'whatsapp', 'web', 'none')),
  -- The AI, in millionths of a US dollar; calls to a model missing from the price list apart.
  ai_micro_usd   bigint NOT NULL DEFAULT 0 CHECK (ai_micro_usd >= 0),
  ai_calls       integer NOT NULL DEFAULT 0,
  ai_replies     integer NOT NULL DEFAULT 0,
  unpriced_calls integer NOT NULL DEFAULT 0,
  -- WhatsApp, as Meta reported each message: charged, free in the monthly free tier, or free
  -- for another reason (a reply in an ad's free entry window…). Rupees for the charged ones
  -- with a rate in the list; charged ones without a rate are counted, not guessed.
  wa_messages    integer NOT NULL DEFAULT 0,
  wa_charged     integer NOT NULL DEFAULT 0,
  wa_free_tier   integer NOT NULL DEFAULT 0,
  wa_free_other  integer NOT NULL DEFAULT 0,
  wa_inr         numeric(14, 4) NOT NULL DEFAULT 0,
  wa_unrated     integer NOT NULL DEFAULT 0,
  computed_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, day, bot_id, channel_type)
);

-- Days before this one (the account's own days) are in the rollups; later ones are read live.
ALTER TABLE tenants ADD COLUMN insights_rolled_until date;

CREATE TABLE usage_alerts (
  tenant_id  uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- bot_budget: a bot's daily AI budget; ai_replies: the plan's AI replies this month.
  kind       text NOT NULL CHECK (kind IN ('bot_budget', 'ai_replies')),
  subject_id uuid NOT NULL,
  -- '2026-11-25' for a day, '2026-11' for a month.
  period     text NOT NULL CHECK (period ~ '^\d{4}-\d{2}(-\d{2})?$'),
  threshold  integer NOT NULL CHECK (threshold IN (80, 100)),
  sent_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, subject_id, period, threshold)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['message_feedback', 'conversation_facts', 'daily_costs', 'usage_alerts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I TO replyo_app
         USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format(
      'CREATE POLICY maintenance_access ON %I TO replyo_ops, replyo_migrator
         USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- WhatsApp's prices, per delivered message, by category, as Meta's INR rate card gives them.
-- Global and dated: a message is priced at the rate in force on its day. Set by operators
-- (admin:wa-rate) from Meta's published list; never guessed. Market: India.
CREATE TABLE wa_rates (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  market          text NOT NULL DEFAULT 'IN' CHECK (market ~ '^[A-Z]{2}$'),
  category        text NOT NULL CHECK (category IN ('marketing', 'utility', 'authentication', 'authentication_international', 'service')),
  inr_per_message numeric(10, 4) NOT NULL CHECK (inr_per_message >= 0),
  effective_from  date NOT NULL,
  source          text NOT NULL CHECK (length(source) BETWEEN 1 AND 200),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (market, category, effective_from)
);
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON wa_rates FROM replyo_app;
