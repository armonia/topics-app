-- 20261228200000-waiting-messages.sql
--
-- The messages of a chat that wait for a turn (CHAT-QUEUE-10). Kept in memory
-- alone, a message already answered with 202 was lost when the server restarted,
-- and one whose row a turn had written but the model never read was never sent
-- again.
--
-- One row per message, deleted when the model speaks on the turn that carries
-- it, or when the person stops that turn. `row_id` is set while a turn that
-- took it has written its row: whoever sends it again reuses that row.
CREATE TABLE IF NOT EXISTS waiting_messages (
  session_key TEXT NOT NULL,
  message_key TEXT NOT NULL,
  id          TEXT NOT NULL,
  text        TEXT NOT NULL,
  author      TEXT,
  sender      TEXT NOT NULL,
  body        TEXT NOT NULL,
  row_id      TEXT,
  PRIMARY KEY (session_key, message_key)
);
