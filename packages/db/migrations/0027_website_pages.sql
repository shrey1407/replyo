-- 0027_website_pages.sql
-- Websites are read again every week by themselves (the worker's `recrawl-sources`, early on
-- Sunday morning in India): a changed page updates the bot without anyone asking, and only text
-- that changed is embedded (paid for) again. To tell the owners when a page has disappeared,
-- Replyo now remembers each page it read.
-- Design: ARCHITECTURE.md §3, §7.

-- Each page of a website source, as last read.
--   ok:   read the last time the crawl reached it.
--   gone: it had been read, then answered 404 or 410; the bot no longer uses it.
-- A page the crawl merely didn't reach this time (it took too long, nothing links to it any
-- more, the page limit) says nothing about the page itself: its row stays as it was.
CREATE TABLE kb_pages (
  id             uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  source_id      uuid NOT NULL,
  -- As the crawl reached it: no fragment, no trailing slash (core/knowledge/crawl.ts).
  url            text NOT NULL CHECK (length(url) BETWEEN 1 AND 2000),
  -- SHA-256 of the page's text as last read: tells a changed page from an unchanged one.
  fingerprint    text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  title          text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  status         text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'gone')),
  -- What the page last answered: 200 (or another 2xx) when read, 404 or 410 once gone.
  http_status    integer CHECK (http_status BETWEEN 100 AND 599),
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  gone_at        timestamptz,
  UNIQUE (tenant_id, id),
  -- One row per page of a source; also how a source's pages are found.
  UNIQUE (tenant_id, source_id, url),
  FOREIGN KEY (tenant_id, source_id) REFERENCES kb_sources (tenant_id, id) ON DELETE CASCADE,
  CHECK ((status = 'gone') = (gone_at IS NOT NULL))
);

ALTER TABLE kb_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE kb_pages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kb_pages TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON kb_pages TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- The owners hear when pages they had have disappeared: one notice per page, sent together as
-- one email per website (core/skills/housekeeping.ts). Unique per page, like every notice: a
-- page that stays gone is told about once.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check,
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('lead', 'handoff_waiting', 'page_gone'));

-- Websites, oldest attempt first, for the weekly job below.
CREATE INDEX kb_sources_websites_idx ON kb_sources (updated_at) WHERE kind = 'website';

-- The weekly job's only look across accounts, IDs only (like stale_embedding_sources): website
-- sources not read since p_before (last_synced_at) and not tried since either (updated_at: a
-- read that failed this week isn't tried again until next week), not waiting to be read or
-- being read, of a bot that isn't deleted, in an account whose bots answer (not suspended, not
-- closing, as resolve_bot_handle has it). A few at a time: the worker paces the reads.
CREATE FUNCTION due_website_sources(
  p_before timestamptz,
  p_limit integer DEFAULT 10,
  -- Only these accounts; null: every account (the worker's normal run). Tests share a database.
  p_tenants uuid[] DEFAULT NULL
)
RETURNS TABLE (tenant_id uuid, source_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.tenant_id, s.id
    FROM kb_sources s
    JOIN bots b ON b.tenant_id = s.tenant_id AND b.id = s.bot_id
    JOIN tenants t ON t.id = s.tenant_id
   WHERE s.kind = 'website'
     AND s.status IN ('ready', 'failed')
     AND (s.last_synced_at IS NULL OR s.last_synced_at < p_before)
     AND s.updated_at < p_before
     AND b.deleted_at IS NULL
     AND t.status = 'active' AND t.closes_at IS NULL
     AND (p_tenants IS NULL OR s.tenant_id = ANY (p_tenants))
   ORDER BY s.updated_at, s.id
   LIMIT p_limit
$$;

-- The app role's, like every lookup across accounts (0017 keeps PUBLIC out by default).
REVOKE ALL ON FUNCTION due_website_sources(timestamptz, integer, uuid[]) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION due_website_sources(timestamptz, integer, uuid[]) TO replyo_app;
