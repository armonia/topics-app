-- A chat waits for a GitHub pull request event (merged, dequeued, checks done) and is woken once, by the server.
CREATE TABLE IF NOT EXISTS pr_waits (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  until_event TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  wake_text TEXT,
  wake_state TEXT NOT NULL DEFAULT 'none',
  last_seen TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pr_waits_open ON pr_waits(state, wake_state);
