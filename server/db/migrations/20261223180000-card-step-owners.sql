-- Who does each step of a card (KANBAN-RECON-03, 04).
--
-- `approval` on a card IS `tasks.auto_merge_intent` (one stored value), which
-- gains a fourth value, 'ai_ask'. SQLite cannot widen a CHECK in place: the
-- column is rebuilt and keeps its name.
ALTER TABLE tasks ADD COLUMN auto_merge_intent_next TEXT NOT NULL DEFAULT 'board' CHECK (auto_merge_intent_next IN ('board', 'yes', 'no', 'ai_ask'));
UPDATE tasks SET auto_merge_intent_next = auto_merge_intent WHERE auto_merge_intent != 'board';
ALTER TABLE tasks DROP COLUMN auto_merge_intent;
ALTER TABLE tasks RENAME COLUMN auto_merge_intent_next TO auto_merge_intent;

-- A board's defaults. No row = 'ai'; `approval` follows the merge switch, and a
-- row for it only ever says 'ai_ask'.
CREATE TABLE IF NOT EXISTS board_step_owners (
  project_id TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN ('work', 'review', 'approval', 'conflict')),
  owner TEXT NOT NULL CHECK (owner IN ('ai', 'person', 'ai_ask')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, step)
);

-- A card's own choices; they win over the board's.
CREATE TABLE IF NOT EXISTS card_step_owners (
  card_id TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN ('work', 'review', 'conflict')),
  owner TEXT NOT NULL CHECK (owner IN ('ai', 'person', 'ai_ask')),
  PRIMARY KEY (card_id, step)
);

-- "I'll take it": while the row is here, no automation touches the card.
CREATE TABLE IF NOT EXISTS card_holds (
  card_id TEXT PRIMARY KEY,
  held_by TEXT NOT NULL,
  quote TEXT,
  held_at TEXT NOT NULL
);

-- Every change of owner on a card: since when, by whom, with which words.
CREATE TABLE IF NOT EXISTS card_step_log (
  card_id TEXT NOT NULL,
  step TEXT NOT NULL,
  owner TEXT,
  actor TEXT NOT NULL,
  quote TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_step_log_card ON card_step_log(card_id);

-- A person's "reviewed" on one delivered commit (`review = person`).
CREATE TABLE IF NOT EXISTS card_review_oks (
  card_id TEXT PRIMARY KEY,
  commit_sha TEXT NOT NULL,
  at TEXT NOT NULL
);
