-- 0005_self_healing.sql
-- Phase 1, milestone 3: the reconciler (re-queues work that should be moving but isn't) and
-- the Telegram webhook drift check. Both look across businesses, so each gets one narrow
-- lookup that returns IDs only — never content — like polling_telegram_channels() (0002).
-- Design: ARCHITECTURE.md §3, §4.1, §18.7 · D-003, D-006, D-039.

-- What the reconciler re-queues (ARCHITECTURE §4.1), with p_wait = 2 and p_sending = 5 minutes:
--   event    — saved but not processed after p_wait (the queue was down, or a job was lost)
--   ai       — the newest unanswered message of a chat whose oldest one waited p_wait, with no
--              AI turn holding the chat
--   send     — a reply still queued after p_wait
--   sending  — a reply stuck mid-send for p_sending: its worker died (at-least-once, D-006)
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
$$;

-- Live Telegram bots in webhook mode, for the drift check (ARCHITECTURE §18.7).
CREATE FUNCTION webhook_telegram_channels()
RETURNS TABLE (tenant_id uuid, channel_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.tenant_id, c.id
  FROM channels c
  JOIN telegram_bots b ON b.channel_id = c.id
  WHERE c.type = 'telegram' AND c.status = 'active' AND b.transport = 'webhook'
$$;

REVOKE ALL ON FUNCTION stuck_work(integer, interval, interval) FROM replyo_ops;
REVOKE ALL ON FUNCTION webhook_telegram_channels() FROM replyo_ops;
