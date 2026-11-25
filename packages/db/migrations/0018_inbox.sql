-- 0018_inbox.sql
-- The team inbox (Phase 5's screens, on Phase 4's dashboard): who is handling a handed-over
-- chat, the team's own notes on it, and a person taking over a chat the AI was having.
-- Design: ARCHITECTURE.md §11, §19 · D-103, D-104 · SECURITY.md §10.

-- Who claimed a handoff; null while it waits for someone. A removed user's claims are let go.
ALTER TABLE handoffs ADD COLUMN claimed_by uuid REFERENCES auth_users (id) ON DELETE SET NULL;
CREATE INDEX handoffs_open_idx ON handoffs (tenant_id, created_at) WHERE ended_at IS NULL;

-- taken_over: someone from the team took the chat from the AI themselves (the inbox).
ALTER TABLE handoffs DROP CONSTRAINT handoffs_reason_check,
  ADD CONSTRAINT handoffs_reason_check CHECK (reason IN ('asked', 'ai', 'unsure', 'repeated',
    'angry', 'tool_failing', 'budget', 'taken_over'));

-- Notes the team writes on a chat. Never sent to the customer, and they go with the chat when
-- the person's data is deleted (contract 5 in docs/TRACKS.md).
CREATE TABLE conversation_notes (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL,
  author_user_id   uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  text             text NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
    ON DELETE CASCADE
);
CREATE INDEX conversation_notes_chat_idx
  ON conversation_notes (tenant_id, conversation_id, created_at);

ALTER TABLE conversation_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON conversation_notes TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON conversation_notes TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);
