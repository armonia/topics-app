-- Two things of the scheduled review's single judge (change ti-aspetta-un-solo-conto, T5).
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- reviewer_covers: JSON list of the classes the reviewer decides instead of
-- handing them to a person. NULL = inherit the global row, then the default,
-- which is empty (nothing changes). Money, real people and the CI's judge stay
-- with a person even when listed.
ALTER TABLE board_workflow_rules ADD COLUMN reviewer_covers TEXT;

-- One row per outcome of a pass: the card, the commit it judged (NULL for a
-- card with no delivery), the outcome and the reason in one line.
CREATE TABLE IF NOT EXISTS scheduled_review_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  commit_sha TEXT,
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_review_outcomes_task ON scheduled_review_outcomes (task_id, at);
