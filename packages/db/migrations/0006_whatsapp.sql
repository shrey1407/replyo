-- 0006_whatsapp.sql
-- Phase 1, milestone 3: WhatsApp through the same pipeline. Bring-your-own (D-029): each
-- business's own Meta app sends webhooks to its own URL (/webhooks/whatsapp/t/<key>), proves
-- them with its own app secret (HMAC over the raw body), and set it up with its own verify
-- token. The app secret is envelope-encrypted like the access token (D-044); the verify token
-- is only needed for comparison, so only its SHA-256 is kept.
-- Design: ARCHITECTURE.md §2 (Step 1), §18.2 · D-029, D-044.

ALTER TABLE whatsapp_accounts
  ADD COLUMN app_secret_ciphertext bytea,
  ADD COLUMN verify_token_hash bytea;

-- The only lookup before tenant context exists, like resolve_telegram_webhook (0002): the
-- channel behind a webhook URL key, and what the api needs to check a request came from Meta.
CREATE FUNCTION resolve_whatsapp_webhook(p_key text)
RETURNS TABLE (
  tenant_id uuid,
  channel_id uuid,
  channel_status text,
  phone_number_id text,
  app_secret_ciphertext bytea,
  verify_token_hash bytea
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.tenant_id, c.id, c.status, w.phone_number_id, w.app_secret_ciphertext,
         w.verify_token_hash
  FROM channels c
  JOIN whatsapp_accounts w ON w.channel_id = c.id
  WHERE c.webhook_key = p_key AND c.type = 'whatsapp'
$$;

REVOKE ALL ON FUNCTION resolve_whatsapp_webhook(text) FROM replyo_ops;
