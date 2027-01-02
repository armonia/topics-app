-- chat-tool-limits
--
-- The only tools a chat may use, fixed when it is born (CHAT-FORK-06): a JSON
-- array of names, empty = none. No row = no limit, which is every chat made
-- before this. A table of its own and not a column of `topics`, so that no
-- write of a topic can drop the limit by leaving the field out.
CREATE TABLE IF NOT EXISTS chat_tool_limits (
  session_key TEXT PRIMARY KEY REFERENCES topics(session_key) ON DELETE CASCADE,
  tools TEXT NOT NULL,
  created_at TEXT NOT NULL
);
