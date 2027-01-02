-- 20261222223953-messages-spend-index.sql
--
-- The spend verdict of a native sub-agent (`spent`,
-- server/lib/native-subagent-spend.ts) sums five numbers over the assistant
-- rows of its sessions, on every turn and while a turn runs:
--   SELECT SUM(cost_cents), SUM(... usage_*, cache_* ...) FROM messages
--    WHERE role = 'assistant' AND session_key IN (?, ...) [AND timestamp >= ?]
-- idx_messages_session found the rows, then SQLite loaded each one to read
-- them, and they sit after `content`: a heavy message walks its whole overflow
-- chain. 9 blocks over 1 s in 21 hours of production, 3.3 s the worst
-- (2026-12-22).
--
-- COVERING (every column the statement names, `role` included), so the table is
-- never read. PARTIAL on the role, so user and system rows cost nothing here.
CREATE INDEX IF NOT EXISTS idx_messages_spend
  ON messages(session_key, timestamp, cost_cents, usage_prompt_tokens, usage_completion_tokens,
              cache_read_tokens, cache_creation_tokens, role)
  WHERE role = 'assistant';
