-- 20261216160000-chat-move.sql: a chat opened by hand can be moved under another chat (card 43ff321b).
-- An adopted chat is a `subagents` row like a native child's, marked with when and by whom it was adopted:
-- its parent hears every turn it ends, and the rules meant for spawned children (no slash commands, tool
-- trimming, archive after the turn, the 24 h resume window) leave it alone, since a person still owns it.
ALTER TABLE subagents ADD COLUMN adopted_at TEXT;
ALTER TABLE subagents ADD COLUMN adopted_by TEXT;

-- A session a person allowed to move chats that are not its own (an agent is refused with a 403 otherwise).
CREATE TABLE IF NOT EXISTS chat_move_grants (
  session_key TEXT PRIMARY KEY,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL
);
