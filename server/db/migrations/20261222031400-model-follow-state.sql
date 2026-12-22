-- model_follow_state: the newest model version each line has followed
-- (services/model-follow.ts). A line is a Claude family (`claude:opus`) or a
-- Codex model that declares an upgrade (`codex:gpt-5.6-sol`). Persisted so the
-- follow is idempotent across restarts: a choice moves once per release, and a
-- person who picks the old version again keeps it until the next release.
--   followed  the id the saved choices were moved to
--   previous  the id they were moved from
--   pending   JSON array of choices that were skipped (turn in flight, card in
--             progress, CLI without the new id) and still owe the move
CREATE TABLE IF NOT EXISTS model_follow_state (
  line TEXT PRIMARY KEY,
  followed TEXT NOT NULL,
  previous TEXT,
  pending TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

-- model_follow_moves: every saved choice the follow moved, with the value it had
-- before, so a move can be undone. Its own table because activity_log keeps only
-- the newest 10000 rows.
CREATE TABLE IF NOT EXISTS model_follow_moves (
  id INTEGER PRIMARY KEY,
  line TEXT NOT NULL,
  ref TEXT NOT NULL,
  from_value TEXT NOT NULL,
  to_value TEXT NOT NULL,
  moved_at TEXT NOT NULL
);
