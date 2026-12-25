-- What a chat waits for before it can be closed (CHAT-CLOSE-02).
-- The agent's last declaration, one row per chat: a new one replaces it.
CREATE TABLE IF NOT EXISTS chat_close_declarations (
  topic_id TEXT PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('closable', 'waiting')),
  reason TEXT NOT NULL DEFAULT '',
  waits_json TEXT NOT NULL DEFAULT '[]',
  declared_at TEXT NOT NULL
);
-- The pull requests seen merged or closed: what settles a wait on one, for every chat that names it.
CREATE TABLE IF NOT EXISTS pull_request_ends (
  repo TEXT NOT NULL COLLATE NOCASE,
  pr_number INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('MERGED', 'CLOSED')),
  seen_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr_number)
);
-- A chat that handed its waits to another before being archived; moved_json is what Undo puts back.
CREATE TABLE IF NOT EXISTS chat_close_handoffs (
  id TEXT PRIMARY KEY,
  from_topic_id TEXT NOT NULL,
  to_topic_id TEXT NOT NULL,
  moved_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  undone_at TEXT
);
