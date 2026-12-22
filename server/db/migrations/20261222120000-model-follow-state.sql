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
