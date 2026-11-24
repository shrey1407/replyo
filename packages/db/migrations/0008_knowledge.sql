-- 0008_knowledge.sql
-- Phase 2, milestone 2: a bot's content (D-051) — text, Q&A pairs, files and websites — cut into
-- searchable pieces with a meaning vector (embedding) and a keyword index each.
-- Design: ARCHITECTURE.md §7, §9 · D-013, D-014, D-054.

-- Uploaded files, kept so a source can be read again (a better parser, a new embedding model).
-- In Postgres for now; S3 in production (D-054). The same file twice is stored once (EC-E13).
CREATE TABLE blobs (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  sha256      bytea NOT NULL CHECK (length(sha256) = 32),
  size_bytes  integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 20971520),
  mime_type   text NOT NULL,
  content     bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, sha256)
);

-- One piece of a bot's content: pasted text, its Q&A pairs, a file, or a website.
CREATE TABLE kb_sources (
  id             uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id         uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('text', 'faq', 'file', 'website')),
  title          text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- pending: queued · processing: being read · ready: searchable · failed: see `error`.
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
  error          text,
  -- The searchable version; each re-read builds the next one and swaps it in at once (EC-E14).
  version        integer NOT NULL DEFAULT 0,
  -- Goes up with every change to the content (new Q&A pairs, a re-sync). A read that started
  -- on an older revision never overwrites a newer one; each revision gets its own ingest job.
  revision       integer NOT NULL DEFAULT 0,
  content        text CHECK (length(content) <= 200000),
  blob_id        uuid,
  file_name      text,
  url            text,
  -- SHA-256 of the extracted text: unchanged content is never embedded twice.
  content_hash   text,
  stats          jsonb NOT NULL DEFAULT '{}',
  last_synced_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, blob_id) REFERENCES blobs (tenant_id, id),
  CHECK ((kind = 'text') = (content IS NOT NULL)),
  CHECK ((kind = 'file') = (blob_id IS NOT NULL)),
  CHECK ((kind = 'website') = (url IS NOT NULL))
);

CREATE INDEX kb_sources_bot_idx ON kb_sources (tenant_id, bot_id);
-- One Q&A source per bot: its pairs are edited in place.
CREATE UNIQUE INDEX kb_sources_one_faq_per_bot ON kb_sources (bot_id) WHERE kind = 'faq';

CREATE TABLE faqs (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id      uuid NOT NULL,
  source_id   uuid NOT NULL,
  question    text NOT NULL CHECK (length(question) BETWEEN 1 AND 500),
  answer      text NOT NULL CHECK (length(answer) BETWEEN 1 AND 4000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX faqs_source_idx ON faqs (tenant_id, source_id);

CREATE TABLE kb_chunks (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  bot_id           uuid NOT NULL,
  source_id        uuid NOT NULL,
  version          integer NOT NULL,
  ordinal          integer NOT NULL,
  -- "Returns policy › Refund timeline": where the piece sits, shown to the AI with it.
  title_path       text NOT NULL DEFAULT '',
  content          text NOT NULL CHECK (length(content) BETWEEN 1 AND 8000),
  url              text,
  page             integer,
  token_count      integer NOT NULL,
  is_faq           boolean NOT NULL DEFAULT false,
  embedding        vector(1536) NOT NULL,
  embedding_model  text NOT NULL,
  tsv              tsvector GENERATED ALWAYS AS
                   (to_tsvector('simple', title_path || ' ' || content)) STORED,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bot_id) REFERENCES bots (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX kb_chunks_source_idx ON kb_chunks (tenant_id, source_id, version);
CREATE INDEX kb_chunks_bot_idx ON kb_chunks (tenant_id, bot_id);
-- Meaning search; pgvector ≥ 0.8 "iterative scans" keep the account and bot filters from
-- starving the results (ARCHITECTURE §7).
CREATE INDEX kb_chunks_embedding_idx ON kb_chunks USING hnsw (embedding vector_cosine_ops);
-- Keyword search ('simple' configuration, so Hinglish and brand names match as written).
CREATE INDEX kb_chunks_tsv_idx ON kb_chunks USING gin (tsv);

CREATE TRIGGER kb_sources_set_updated_at BEFORE UPDATE ON kb_sources
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER faqs_set_updated_at BEFORE UPDATE ON faqs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE blobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON blobs TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON blobs TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE kb_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kb_sources TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON kb_sources TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE faqs ENABLE ROW LEVEL SECURITY;
ALTER TABLE faqs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON faqs TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON faqs TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE kb_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kb_chunks TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON kb_chunks TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- Embedding calls are AI costs too, counted per bot.
ALTER TABLE llm_runs DROP CONSTRAINT llm_runs_purpose_check,
  ADD CONSTRAINT llm_runs_purpose_check CHECK (purpose IN ('reply', 'understand', 'embed'));

-- The reconciler also re-queues content that was saved but never read (a lost ingest job), or
-- whose reading died midway (ARCHITECTURE §4.1).
DROP FUNCTION stuck_work(integer, interval, interval);
CREATE FUNCTION stuck_work(
  p_limit integer DEFAULT 500,
  p_wait interval DEFAULT '2 minutes',
  p_sending interval DEFAULT '5 minutes'
)
RETURNS TABLE (kind text, tenant_id uuid, id uuid, conversation_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  (SELECT 'event'::text, e.tenant_id, e.id, NULL::uuid
     FROM webhook_events e
    WHERE e.status = 'received' AND e.received_at <= now() - p_wait
    ORDER BY e.received_at
    LIMIT p_limit)
  UNION ALL
  (SELECT DISTINCT ON (m.conversation_id) 'ai'::text, m.tenant_id, m.id, m.conversation_id
     FROM messages m
     JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
    WHERE m.ai_state = 'pending'
      AND c.mode = 'ai'
      AND (c.ai_lease_expires_at IS NULL OR c.ai_lease_expires_at < now())
      AND EXISTS (
        SELECT 1 FROM messages waiting
         WHERE waiting.tenant_id = m.tenant_id
           AND waiting.conversation_id = m.conversation_id
           AND waiting.ai_state = 'pending'
           AND waiting.created_at <= now() - p_wait)
    ORDER BY m.conversation_id, m.created_at DESC, m.id DESC
    LIMIT p_limit)
  UNION ALL
  (SELECT 'send'::text, m.tenant_id, m.id, m.conversation_id
     FROM messages m
    WHERE m.status = 'queued' AND m.updated_at <= now() - p_wait
    ORDER BY m.updated_at
    LIMIT p_limit)
  UNION ALL
  (SELECT 'sending'::text, m.tenant_id, m.id, m.conversation_id
     FROM messages m
    WHERE m.status = 'sending' AND m.updated_at <= now() - p_sending
    ORDER BY m.updated_at
    LIMIT p_limit)
  UNION ALL
  (SELECT 'ingest'::text, s.tenant_id, s.id, NULL::uuid
     FROM kb_sources s
    WHERE (s.status = 'pending' AND s.updated_at <= now() - p_wait)
       OR (s.status = 'processing' AND s.updated_at <= now() - interval '15 minutes')
    ORDER BY s.updated_at
    LIMIT p_limit)
$$;

REVOKE ALL ON FUNCTION stuck_work(integer, interval, interval) FROM replyo_ops;
