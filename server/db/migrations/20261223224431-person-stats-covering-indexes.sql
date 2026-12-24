-- 20261223224431-person-stats-covering-indexes.sql
--
-- The stats of a person (`statistichePersona`, server/lib/person-stats.ts, one
-- call per visible profile of GET /api/people) are two all-time aggregates over
-- messages. idx_messages_author and idx_messages_parent_id found the rows, then
-- SQLite loaded each one to read role, timestamp and usage, which sit after
-- `content`: 85,000 prompts of one author on the measured install, 7.1 s and
-- 6.4 s holding the event loop (2026-12-23).
--
-- COVERING (every column the statements name, `id` of the prompt included), so
-- the table is never read. PARTIAL: a row without an author, or that is not a
-- reply, costs nothing here.
CREATE INDEX IF NOT EXISTS idx_messages_person_prompts
  ON messages(author_person_id, role, timestamp, id)
  WHERE author_person_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_reply_usage
  ON messages(parent_id, role, usage_prompt_tokens, usage_completion_tokens, cost_cents)
  WHERE role = 'assistant';
