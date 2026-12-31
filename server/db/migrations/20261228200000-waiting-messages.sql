-- 20261228200000-waiting-messages.sql
--
-- The messages of a chat that wait for a turn (CHAT-QUEUE-10). Kept in memory
-- alone, a message already answered with 202 was lost when the server restarted,
-- and one whose row a turn had written but the model never read was never sent
-- again.
--
-- One row per message, deleted when the model speaks on the turn that carries
-- it, or when the person stops that turn. `row_id` is set while a turn that
-- took it has written its row: whoever sends it again reuses that row. `wire`
-- is set on one written to the agent CLI's stdin: the uuid the CLI names it by,
-- so a server that restarts asks the CLI instead of sending it a second time.
-- `stopped` marks one a person's Stop held before the turn read it: it goes with
-- the chat's next turn, and no restart opens a turn for it.
CREATE TABLE IF NOT EXISTS waiting_messages (
  session_key TEXT NOT NULL,
  message_key TEXT NOT NULL,
  id          TEXT NOT NULL,
  text        TEXT NOT NULL,
  author      TEXT,
  sender      TEXT NOT NULL,
  body        TEXT NOT NULL,
  row_id      TEXT,
  wire        TEXT,
  stopped     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_key, message_key)
);

-- The row of a waiting message and its link with the line are one write: a
-- server that dies between two left a row no one would send, since sending it
-- again found its key already stored.
CREATE TRIGGER IF NOT EXISTS waiting_message_row_linked
AFTER INSERT ON messages
WHEN NEW.client_message_id IS NOT NULL
BEGIN
  UPDATE waiting_messages SET row_id = NEW.id
    WHERE session_key = NEW.session_key AND message_key = NEW.client_message_id AND row_id IS NULL;
END;
