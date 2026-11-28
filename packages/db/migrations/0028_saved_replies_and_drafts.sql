-- 0028_saved_replies_and_drafts.sql
-- Two helpers for the person answering a handed-over chat in the inbox.
--
--   * Saved replies: answers the team writes once, each with a shortcut ("/refund"), and puts
--     into the reply box by typing it. One list per account, used in every bot's chats. Owners
--     and admins write them; everyone who works the inbox uses them.
--   * AI drafts: the bot writes a reply for the person to check, change and send. A draft is a
--     model call like any other, so it is an llm_runs row (purpose 'draft', still never any
--     text): it counts against the bot's daily AI budget, which counts every call but
--     embeddings, and not against the plan's AI replies, which count purpose 'reply' only.
--     How much the person changed it is kept on the reply they sent (messages.payload.ai_draft):
--     a number from 0 to 1, never the draft itself.

CREATE TABLE saved_replies (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- What follows "/" in the reply box: 1–30 lowercase letters, digits and hyphens.
  shortcut    text NOT NULL CHECK (shortcut ~ '^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$'),
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  -- Who wrote it or changed it last; null once they are gone.
  updated_by  uuid REFERENCES auth_users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, shortcut)
);
-- The export reads an account's rows a page at a time, by ID (0026).
CREATE INDEX saved_replies_tenant_id_id_idx ON saved_replies (tenant_id, id);
CREATE TRIGGER saved_replies_set_updated_at BEFORE UPDATE ON saved_replies
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE saved_replies ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_replies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON saved_replies TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON saved_replies TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- AI drafts are model calls too (see above).
ALTER TABLE llm_runs DROP CONSTRAINT llm_runs_purpose_check,
  ADD CONSTRAINT llm_runs_purpose_check
    CHECK (purpose IN ('reply', 'understand', 'embed', 'summary', 'draft'));
