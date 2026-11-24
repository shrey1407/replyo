-- 0009_answers.sql
-- Phase 2, milestone 3: answers from a bot's content. The questions a bot couldn't answer (the
-- gap list), what each answer was based on, and re-embedding after the embedding model changes.
-- Design: ARCHITECTURE.md §6, §7 · D-012 – D-014.

-- Questions a bot couldn't answer from its content, merged when they mean the same thing, so
-- the owner sees what to add first (ARCHITECTURE §7, "Knowledge gaps").
CREATE TABLE knowledge_gaps (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id           uuid NOT NULL,
  -- The person's words with card numbers, OTPs, Aadhaar, PAN, phone numbers and emails removed.
  question         text NOT NULL CHECK (length(question) BETWEEN 1 AND 500),
  -- The standalone English search query the understand step wrote (D-012).
  query_en         text NOT NULL CHECK (length(query_en) BETWEEN 1 AND 500),
  embedding        vector(1536),
  embedding_model  text,
  times_asked      integer NOT NULL DEFAULT 1 CHECK (times_asked >= 1),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dismissed')),
  last_asked_at    timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  CHECK ((embedding IS NULL) = (embedding_model IS NULL))
);

CREATE INDEX knowledge_gaps_bot_idx ON knowledge_gaps (tenant_id, bot_id, status, times_asked DESC);

CREATE TRIGGER knowledge_gaps_set_updated_at BEFORE UPDATE ON knowledge_gaps
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE knowledge_gaps ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_gaps FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge_gaps TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON knowledge_gaps TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- What an answer was based on: the pieces shown to the AI, and how close the best one was.
-- IDs and a number only — never text (ARCHITECTURE §12).
ALTER TABLE llm_runs
  ADD COLUMN chunk_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN search_confidence real;

-- Sources whose pieces were embedded by another model than the current one. Vectors from two
-- models can't be compared, so the worker re-reads these a few at a time (D-014).
CREATE FUNCTION stale_embedding_sources(p_model text, p_limit integer DEFAULT 20)
RETURNS TABLE (tenant_id uuid, source_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.tenant_id, s.id
    FROM kb_sources s
   WHERE s.status = 'ready'
     AND EXISTS (
       SELECT 1 FROM kb_chunks c
        WHERE c.tenant_id = s.tenant_id
          AND c.source_id = s.id
          AND c.embedding_model <> p_model)
   ORDER BY s.updated_at
   LIMIT p_limit
$$;

REVOKE ALL ON FUNCTION stale_embedding_sources(text, integer) FROM replyo_ops;
