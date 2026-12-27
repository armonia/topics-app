-- The processes a chat's commands left running (card 2001852e): the signal guard
-- lets that chat stop them later, also after a server restart, and archiving the
-- chat stops them. `started` tells a process apart from a later one with its pid.
CREATE TABLE IF NOT EXISTS chat_processes (
  session_key TEXT NOT NULL,
  pid INTEGER NOT NULL,
  started TEXT NOT NULL,
  keep INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_key, pid, started)
);
