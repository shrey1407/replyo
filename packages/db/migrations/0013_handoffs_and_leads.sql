-- 0013_handoffs_and_leads.sql
-- Phase 5, milestone 3: handing chats to a person, and capturing leads (D-017, D-050). Every
-- handoff with why it happened and an AI summary for the agent; leads, asked for once and
-- saved only with consent; and an outbox of emails to owners (a new lead, a handoff waiting
-- 15 minutes).
-- Design: ARCHITECTURE.md §5, §6 "Tools" · D-086 – D-088 · SECURITY.md §7.6.

-- A chat handed to a person. One open handoff per chat; it ends when the AI takes the chat
-- back or the chat is resolved (the inbox, after Phase 4).
CREATE TABLE handoffs (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id           uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  -- asked: the person asked · ai: the AI decided (handoff_to_human, needs_human) · unsure: not
  -- sure twice in a row · repeated: the same question three times · angry · tool_failing ·
  -- budget: the daily AI budget is used up.
  reason           text NOT NULL CHECK (reason IN ('asked', 'ai', 'unsure', 'repeated', 'angry',
                                                   'tool_failing', 'budget')),
  -- The AI's own words on why (handoff_to_human), masked.
  note             text CHECK (length(note) <= 200),
  -- A few lines for the agent, written by the AI shortly after the handoff.
  summary          text CHECK (length(summary) <= 1000),
  summarized_at    timestamptz,
  claimed_at       timestamptz,
  -- The owner was emailed (or there was no one to email) after a 15-minute wait.
  alerted_at       timestamptz,
  ended_at         timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX handoffs_one_open_per_chat ON handoffs (tenant_id, conversation_id)
  WHERE ended_at IS NULL;

-- Someone interested, for a lead-capture bot (capture_lead). One row per chat, so the bot asks
-- at most once (EC-Q10). Nothing personal is kept until the person answers the consent line:
-- name, phone and email exist only on a saved lead (T-45, DPDP).
CREATE TABLE leads (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id           uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  contact_id       uuid NOT NULL,
  -- asked: the consent line was shown · saved: they gave their details · declined: they said no.
  status           text NOT NULL CHECK (status IN ('asked', 'saved', 'declined')),
  interest         text CHECK (length(interest) <= 300),
  name             text CHECK (length(name) BETWEEN 1 AND 120),
  phone_e164       text CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  email            text CHECK (length(email) BETWEEN 3 AND 254),
  -- The consent line's version, as shown; the message that carried it (written in the same
  -- transaction, so an ask exists only if its line went out); and when they agreed by giving
  -- their details.
  consent_version  integer NOT NULL CHECK (consent_version > 0),
  consent_message_id uuid,
  asked_at         timestamptz NOT NULL DEFAULT now(),
  consented_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, conversation_id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE CASCADE,
  -- A customer's erasure takes their lead with it (SECURITY.md §7.6).
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id) ON DELETE CASCADE,
  CHECK ((status = 'saved') = (consented_at IS NOT NULL)),
  CHECK (status <> 'saved' OR phone_e164 IS NOT NULL OR email IS NOT NULL),
  CHECK (status = 'saved' OR (name IS NULL AND phone_e164 IS NULL AND email IS NULL)),
  CHECK (status = 'declined' OR consent_message_id IS NOT NULL)
);

CREATE INDEX leads_bot_idx ON leads (tenant_id, bot_id, consented_at DESC) WHERE status = 'saved';

CREATE TRIGGER leads_set_updated_at BEFORE UPDATE ON leads
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Emails to owners, saved before they're sent (the outbox, like replies): a new lead, a handoff
-- waiting 15 minutes. The email is written at send time from its subject, so the personal data
-- isn't copied here. One email per subject.
CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id      uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('lead', 'handoff_waiting')),
  subject_id  uuid NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- A sender holds it until then: two overlapping runs never send one email twice. After a
  -- failure it's the backoff before the next try.
  locked_until timestamptz,
  last_error  text CHECK (length(last_error) <= 200),
  sent_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind, subject_id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX notifications_pending_idx ON notifications (created_at) WHERE status = 'pending';

-- Where a bot's owner alerts go (until the dashboard has users and their emails).
ALTER TABLE skill_settings
  ADD COLUMN alert_email text CHECK (length(alert_email) BETWEEN 3 AND 254);

-- Handoff summaries are conversation costs too (D-057).
ALTER TABLE llm_runs DROP CONSTRAINT llm_runs_purpose_check,
  ADD CONSTRAINT llm_runs_purpose_check
    CHECK (purpose IN ('reply', 'understand', 'embed', 'summary'));

-- The worker's minute job, across accounts, IDs only (like stuck_work): handoffs still waiting
-- for their summary, handoffs nobody has answered for `p_wait` (business hours are checked by
-- the app), and owner emails still to send.
CREATE FUNCTION skills_work(p_limit integer DEFAULT 50, p_wait interval DEFAULT '15 minutes')
RETURNS TABLE (kind text, tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  (SELECT 'summarize'::text, h.tenant_id, h.id
     FROM handoffs h
    WHERE h.summarized_at IS NULL AND h.ended_at IS NULL
      AND h.created_at > now() - interval '1 day'
    ORDER BY h.created_at
    LIMIT p_limit)
  UNION ALL
  (SELECT 'waiting'::text, h.tenant_id, h.id
     FROM handoffs h
     JOIN conversations c ON c.tenant_id = h.tenant_id AND c.id = h.conversation_id
    WHERE h.ended_at IS NULL AND h.claimed_at IS NULL AND h.alerted_at IS NULL
      AND c.mode = 'human'
      AND h.created_at <= now() - p_wait
      AND h.created_at > now() - interval '7 days'
      AND NOT EXISTS (
        SELECT 1 FROM messages m
         WHERE m.tenant_id = h.tenant_id
           AND m.conversation_id = h.conversation_id
           AND m.author = 'agent'
           AND m.created_at > h.created_at)
    ORDER BY h.created_at
    LIMIT p_limit)
  UNION ALL
  (SELECT 'email'::text, n.tenant_id, n.id
     FROM notifications n
    WHERE n.status = 'pending' AND (n.locked_until IS NULL OR n.locked_until < now())
    ORDER BY n.created_at
    LIMIT p_limit)
$$;

REVOKE ALL ON FUNCTION skills_work(integer, interval) FROM replyo_ops;

ALTER TABLE handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE handoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON handoffs TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON handoffs TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON leads TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON leads TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notifications TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON notifications TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);
