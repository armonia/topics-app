-- 20261231100000-handed-back-messages.sql
--
-- What a person's Stop gave back to the phone that had handed it over
-- (CHAT-QUEUE-12). The phone may ask hours later, or after a restart, and its
-- request may not even have been answered: kept in memory alone, the Stop was
-- forgotten and the phone sent the stopped message again.
--
-- One row per message, deleted when the same key is accepted in line again.
CREATE TABLE IF NOT EXISTS handed_back_messages (
  session_key TEXT NOT NULL,
  message_key TEXT NOT NULL,
  id          TEXT NOT NULL,
  at          TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (session_key, message_key)
);
