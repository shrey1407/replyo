-- 0004_ai_turns.sql
-- Phase 1, milestone 2: the AI turn. A lease per conversation (one AI turn at a time), the AI
-- state of each customer message, and a record of every model call — tokens, cost and latency,
-- never message text.
-- Design: ARCHITECTURE.md §4.3, §6 · D-007, D-011, D-038.

-- One AI turn per conversation at a time (D-007). A dead worker's lease simply expires.
ALTER TABLE conversations
  ADD COLUMN ai_lease_owner text,
  ADD COLUMN ai_lease_expires_at timestamptz;

-- ai_state — pending: waiting for the AI · answered / skipped / failed: the AI is done with it;
-- NULL for everything the AI never looks at (commands, notices, outbound messages).
-- provider_seq — the app's own order within a chat (Telegram: message_id). Events are processed
-- in parallel, so a burst can arrive out of order; the AI reads it in the order it was written.
ALTER TABLE messages
  ADD COLUMN ai_state text CHECK (ai_state IN ('pending', 'answered', 'skipped', 'failed')),
  ADD COLUMN provider_seq bigint;

CREATE INDEX messages_ai_pending_idx ON messages (tenant_id, conversation_id, created_at)
  WHERE ai_state = 'pending';

CREATE TABLE llm_runs (
  id                  uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id     uuid,
  purpose             text NOT NULL CHECK (purpose IN ('reply')),
  provider            text NOT NULL,
  model               text NOT NULL,
  input_tokens        integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cached_input_tokens integer NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
  output_tokens       integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  reasoning_tokens    integer NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  -- Millionths of a US dollar; NULL when the model isn't in our price table.
  cost_micro_usd      bigint CHECK (cost_micro_usd >= 0),
  latency_ms          integer NOT NULL CHECK (latency_ms >= 0),
  outcome             text NOT NULL
                      CHECK (outcome IN ('replied', 'no_reply', 'handoff', 'discarded', 'error')),
  error_code          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  -- The record outlives the conversation (costs stay countable after an erasure).
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE SET NULL (conversation_id)
);

CREATE INDEX llm_runs_tenant_created_idx ON llm_runs (tenant_id, created_at);

ALTER TABLE llm_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON llm_runs TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON llm_runs TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);
