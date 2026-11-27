-- 0024_deleted_bots_stay_deleted.sql
-- A deleted bot is gone to the public, and to the command line (review fix).
--
-- The public lookup by handle (0007, then 0021) still found a deleted bot, so its link page,
-- its chat by handle and every `pnpm replyo … <handle>` command could reach it — and
-- `bot:set <handle> --status live` could bring it back. Its row stays for good, keeping its
-- handle so links already sent never lead to another bot (D-074); the lookup just doesn't find
-- it any more. CREATE OR REPLACE keeps the function's owner and grants.
CREATE OR REPLACE FUNCTION resolve_bot_handle(p_handle text)
RETURNS TABLE (tenant_id uuid, bot_id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT b.tenant_id, b.id,
         CASE WHEN t.status <> 'active' OR t.closes_at IS NOT NULL THEN 'paused' ELSE b.status END
    FROM bots b
    JOIN tenants t ON t.id = b.tenant_id
   WHERE b.handle = p_handle AND b.deleted_at IS NULL
$$;
