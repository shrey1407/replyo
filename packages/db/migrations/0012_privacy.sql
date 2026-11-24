-- 0012_privacy.sql
-- Phase 4, milestone 3: a person's data rights (SECURITY.md §7.3). "Delete my data" — from
-- Telegram, WhatsApp or the dashboard — becomes one erasure request; a worker job deletes the
-- person's contact and everything that hangs off it (conversations, messages, pending buttons,
-- their raw webhook events), and the request keeps only keyed hashes (D-018). A nightly purge
-- deletes what is past the account's retention period.
-- Design: ARCHITECTURE.md §3, §9 · D-018, D-075, D-076.

CREATE TABLE erasure_requests (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- The contact it is about: a bare ID, pointing at nothing once the job has run.
  contact_id    uuid,
  channel_type  text NOT NULL CHECK (channel_type ~ '^[a-z]{2,20}$'),
  -- HMAC(pepper, channel + the person's ID) and, when known, of their verified phone number:
  -- proof that the request was handled, useless for finding out who it was.
  identity_hash bytea NOT NULL,
  phone_hash    bytea,
  -- customer: the person asked in the chat · dashboard: the business asked for them.
  source        text NOT NULL CHECK (source IN ('customer', 'dashboard')),
  requested_by  uuid,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  -- The last message to the person ("your data will be deleted") goes out first.
  not_before    timestamptz NOT NULL DEFAULT now(),
  -- What was deleted: counts only.
  counts        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(counts) = 'object'),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  CHECK ((status = 'done') = (completed_at IS NOT NULL))
);
CREATE INDEX erasure_requests_pending_idx ON erasure_requests (not_before) WHERE status = 'pending';
COMMENT ON TABLE erasure_requests IS 'Delete-my-data requests: keyed hashes and counts only (D-018).';

ALTER TABLE erasure_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE erasure_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON erasure_requests TO replyo_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY maintenance_access ON erasure_requests TO replyo_ops, replyo_migrator
  USING (true) WITH CHECK (true);

-- Erasure requests due now, across accounts, for the worker's sweep: IDs only.
CREATE FUNCTION pending_erasures(p_limit integer DEFAULT 50)
RETURNS TABLE (tenant_id uuid, request_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.tenant_id, r.id
    FROM erasure_requests r
   WHERE r.status = 'pending' AND r.not_before <= now()
   ORDER BY r.not_before
   LIMIT p_limit
$$;

-- Every account, for the nightly retention purge, which then works inside each one's RLS scope.
CREATE FUNCTION retention_accounts()
RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id FROM tenants t ORDER BY t.id
$$;

-- Only the app role may call them (see 0011 on why PUBLIC must be revoked explicitly).
REVOKE ALL ON FUNCTION pending_erasures(integer) FROM PUBLIC, replyo_ops;
REVOKE ALL ON FUNCTION retention_accounts() FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION pending_erasures(integer) TO replyo_app;
GRANT EXECUTE ON FUNCTION retention_accounts() TO replyo_app;
