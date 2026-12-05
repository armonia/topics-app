-- 20261202214359-session-handoffs.sql
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- A handoff between sessions (change contesto-e-memoria, CTX-MEM-02). It is
-- addressed to a session id or a card id and delivered once, only on an exact
-- match: never by repository or folder. Purely additive (one new table), so a
-- plain revert leaves nothing behind; the nightly snapshot is the safety net.
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  from_session TEXT,
  to_session TEXT,
  to_card TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  delivered_to TEXT
);
CREATE INDEX IF NOT EXISTS idx_handoffs_pending ON handoffs (delivered_at, to_session, to_card);
