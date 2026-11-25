-- 0019_skills_work_scope.sql
-- The skills' minute job (0016) can be asked about some accounts only. It used to list the
-- oldest work of every account and leave the choice to the caller, so with enough open
-- handoffs elsewhere, the accounts asked about never made it past the limit (found when the
-- inbox's tests left handoffs open in the shared test database). Now the filter comes before
-- the limit. Design: D-086 – D-088.

DROP FUNCTION skills_work(integer, interval);

CREATE FUNCTION skills_work(
  p_limit integer DEFAULT 50,
  p_wait interval DEFAULT '15 minutes',
  -- Only these accounts; null: every account (the worker's normal run).
  p_tenants uuid[] DEFAULT NULL
)
RETURNS TABLE (kind text, tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  (SELECT 'summarize'::text, h.tenant_id, h.id
     FROM handoffs h
    WHERE h.summarized_at IS NULL AND h.ended_at IS NULL
      AND h.created_at > now() - interval '1 day'
      AND (p_tenants IS NULL OR h.tenant_id = ANY (p_tenants))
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
      AND (p_tenants IS NULL OR h.tenant_id = ANY (p_tenants))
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
      AND (p_tenants IS NULL OR n.tenant_id = ANY (p_tenants))
    ORDER BY n.created_at
    LIMIT p_limit)
$$;

-- The app role's, like every lookup across accounts (0017 keeps PUBLIC out by default).
REVOKE ALL ON FUNCTION skills_work(integer, interval, uuid[]) FROM PUBLIC, replyo_ops;
GRANT EXECUTE ON FUNCTION skills_work(integer, interval, uuid[]) TO replyo_app;
