-- The card reconciler's own tables (KANBAN-RECON-01, 02). No foreign keys and no
-- column on `tasks` or `board_settings`: the reconciler is meant to be lifted out
-- into a separate service, and it never writes on a card.

-- Per board: 'off' (no row is the same), 'shadow' (read only) or 'on'.
CREATE TABLE IF NOT EXISTS reconciler_boards (
  project_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('off', 'shadow', 'on')),
  updated_at INTEGER NOT NULL
);

-- One row per effect, written BEFORE the effect.
CREATE TABLE IF NOT EXISTS reconciler_actions (
  card_id TEXT NOT NULL,
  step TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  round INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('intent', 'sent', 'failed', 'done', 'dropped')),
  attempts INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (card_id, step, commit_sha, round)
);

-- The last decision per open card: why it stands still and when it is looked at again.
CREATE TABLE IF NOT EXISTS reconciler_cards (
  card_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  step TEXT,
  commit_sha TEXT,
  round INTEGER,
  reason TEXT,
  resume_at INTEGER,
  since INTEGER NOT NULL,
  observed TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reconciler_cards_project ON reconciler_cards(project_id);

-- Where the read-only run would have decided differently from today's code.
CREATE TABLE IF NOT EXISTS reconciler_divergences (
  card_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mine TEXT NOT NULL,
  today TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  round INTEGER NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (card_id, kind, mine, today, commit_sha, round)
);
CREATE INDEX IF NOT EXISTS idx_reconciler_divergences_project ON reconciler_divergences(project_id, at);
