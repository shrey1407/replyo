-- migrate:no-transaction
-- 0026_cascade_and_paging_indexes.sql
-- Review fix: indexes for what deletes, and pages through, an account's rows.
--
--   * Deleting a chat (retention, erasure) deletes or clears every row that points at it, and
--     deleting a person does the same for theirs. PostgreSQL finds those rows by the foreign
--     key's columns; without an index it reads all of the account's rows, for each chat.
--   * The retention purge deletes an account's raw webhook copies by age, account by account,
--     and deleting an account deletes them all.
--   * "Export everything" (D-108) reads each table a page at a time: the account's rows after
--     the last ID, in ID order. Without (tenant_id, id), each page walks the table from the
--     start, every account's rows included.
--
-- CONCURRENTLY builds an index without stopping writes (messages, model calls and audit lines
-- keep arriving), so this file runs outside a transaction, a statement at a time. IF NOT EXISTS
-- lets a rerun after a failure carry on; the runner says if a failed build left one half-made.

-- What points at a chat. (Messages, notes, leads, facts and tool calls already have theirs.)
CREATE INDEX CONCURRENTLY IF NOT EXISTS llm_runs_conversation_idx
  ON llm_runs (tenant_id, conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS handoffs_conversation_idx
  ON handoffs (tenant_id, conversation_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS support_tickets_conversation_idx
  ON support_tickets (tenant_id, conversation_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS web_sessions_conversation_idx
  ON web_sessions (tenant_id, conversation_id);

-- What points at a person. (Their conversation, tickets, tool calls and sessions have theirs.)
CREATE INDEX CONCURRENTLY IF NOT EXISTS leads_contact_idx ON leads (tenant_id, contact_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS pending_actions_contact_idx
  ON pending_actions (tenant_id, contact_id);

-- An account's raw webhook copies, oldest first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS webhook_events_tenant_received_idx
  ON webhook_events (tenant_id, received_at);

-- The export's pages, for the tables that had no (tenant_id, id) key.
CREATE INDEX CONCURRENTLY IF NOT EXISTS llm_runs_tenant_id_id_idx ON llm_runs (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_logs_tenant_id_id_idx ON audit_logs (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS tool_calls_tenant_id_id_idx ON tool_calls (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS faqs_tenant_id_id_idx ON faqs (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS knowledge_gaps_tenant_id_id_idx
  ON knowledge_gaps (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS message_feedback_tenant_id_id_idx
  ON message_feedback (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_notes_tenant_id_id_idx
  ON conversation_notes (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS imported_orders_tenant_id_id_idx
  ON imported_orders (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS products_tenant_id_id_idx ON products (tenant_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS skill_settings_tenant_id_id_idx
  ON skill_settings (tenant_id, id);
