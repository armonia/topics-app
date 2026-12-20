-- 20261209080000-engine-fallback.sql
--
-- Engine fallback when a plan is spent (card 8472d83a).
--
-- board_settings.dispatch_fallback_order: the engines a card of this board may
-- move to, comma separated, first has priority ("claude,codex,jcode"). NULL =
-- the built-in order.
ALTER TABLE board_settings ADD COLUMN dispatch_fallback_order TEXT;
-- board_settings.dispatch_client_board: the cards of this board are for a
-- client. They may take the last quota of a fallback engine.
ALTER TABLE board_settings ADD COLUMN dispatch_client_board INTEGER NOT NULL DEFAULT 0;
-- A card moved to another engine and the model it had before, so the way back
-- survives a restart.
CREATE TABLE IF NOT EXISTS task_fallback_moves (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  from_model TEXT,
  engine TEXT NOT NULL,
  to_model TEXT NOT NULL,
  effort TEXT,
  moved_at TEXT NOT NULL
);
