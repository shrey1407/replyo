-- 0003_poller_keeps_no_offset.sql
-- Phase 1, milestone 1: the local-development poller no longer saves its offset.
-- Telegram itself remembers which updates were confirmed, and update IDs can jump backwards
-- (after a week without updates, the next ID is random), so a saved offset could make a
-- restarted poller skip new messages.
-- Design: ARCHITECTURE.md §18.4.

ALTER TABLE telegram_bots DROP COLUMN poll_offset;
