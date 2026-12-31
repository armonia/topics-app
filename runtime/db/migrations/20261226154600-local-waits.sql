-- A chat waits for a fact of this machine (a file, a process, a launchd job) and is woken once, by the server.
CREATE TABLE IF NOT EXISTS local_waits (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'pid', 'launchd')),
  target TEXT NOT NULL,
  contains_text TEXT,
  on_change INTEGER NOT NULL DEFAULT 0,
  baseline TEXT,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  wake_text TEXT,
  wake_state TEXT NOT NULL DEFAULT 'none',
  last_seen TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_local_waits_open ON local_waits(state, wake_state);
