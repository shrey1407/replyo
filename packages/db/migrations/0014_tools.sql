-- 0014_tools.sql
-- Phase 5, milestone 1: the AI uses tools (D-015, D-048, D-050). Each bot's skill settings
-- (opening hours for now), a record of every tool call (for limits and costs, never the
-- arguments), and support tickets.
-- Design: ARCHITECTURE.md §6 "Tools" · D-080 – D-082.

-- Settings that only skills use, one row per bot. Opening hours are a weekly table plus
-- holidays and special days (ARCHITECTURE §6, EC-F09); the shape is checked by the app.
CREATE TABLE skill_settings (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id      uuid NOT NULL,
  hours       jsonb CHECK (hours IS NULL OR jsonb_typeof(hours) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, bot_id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE
);

CREATE TRIGGER skill_settings_set_updated_at BEFORE UPDATE ON skill_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Every tool call the AI made: which tool, how it went, how long it took. Never the arguments
-- or the result, which may be personal. Counts per customer drive the lookup limits (EC-F03);
-- failures drive the "a tool keeps failing" handoff.
CREATE TABLE tool_calls (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id           uuid NOT NULL,
  -- Empty when the owner tried a question from the command line.
  conversation_id  uuid,
  contact_id       uuid,
  tool             text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{2,39}$'),
  -- ok: it ran · invalid: bad arguments · limited: over a rate limit · error, timeout: it failed.
  outcome          text NOT NULL
                   CHECK (outcome IN ('ok', 'invalid', 'limited', 'error', 'timeout')),
  latency_ms       integer NOT NULL CHECK (latency_ms >= 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  -- The record outlives an erased customer, like llm_runs: counts stay, the link goes.
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE SET NULL (conversation_id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
    ON DELETE SET NULL (contact_id)
);

CREATE INDEX tool_calls_contact_idx ON tool_calls (tenant_id, contact_id, created_at)
  WHERE contact_id IS NOT NULL;
CREATE INDEX tool_calls_conversation_idx ON tool_calls (tenant_id, conversation_id, created_at)
  WHERE conversation_id IS NOT NULL;

-- A problem the team follows up on, raised by the AI for the customer (create_support_ticket).
-- One open ticket per chat, so asking twice gives the same number (EC-F10).
CREATE TABLE support_tickets (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id           uuid NOT NULL,
  conversation_id  uuid NOT NULL,
  contact_id       uuid NOT NULL,
  -- Per account, counting up from 1001: customers quote "T-1042".
  number           integer NOT NULL CHECK (number > 0),
  summary          text NOT NULL CHECK (length(summary) BETWEEN 1 AND 500),
  category         text NOT NULL
                   CHECK (category IN ('order', 'delivery', 'payment', 'refund', 'product',
                                       'account', 'other')),
  priority         text NOT NULL CHECK (priority IN ('low', 'normal', 'high')),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  -- A customer's erasure takes their tickets with it (DPDP, SECURITY.md §7).
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id) ON DELETE CASCADE,
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);

CREATE UNIQUE INDEX support_tickets_one_open_per_chat ON support_tickets (tenant_id, conversation_id)
  WHERE status = 'open';
CREATE INDEX support_tickets_contact_idx ON support_tickets (tenant_id, contact_id, created_at);

CREATE TRIGGER support_tickets_set_updated_at BEFORE UPDATE ON support_tickets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE skill_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON skill_settings TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON skill_settings TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE tool_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tool_calls TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON tool_calls TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON support_tickets TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON support_tickets TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);
