-- What a `spawn_agent` child running on a paired node has spent, as the node's
-- run report says it (server/lib/native-subagent-spend.ts). Such a child has no
-- chat and no messages here, so the parent's ceiling reads it from these rows.
-- Each row is the rise since the previous report, dated, so the 24 h window of
-- the parent ceiling holds for it too.
CREATE TABLE IF NOT EXISTS subagent_remote_spend (
  subagent_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  cents INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_subagent_remote_spend ON subagent_remote_spend(subagent_id);
