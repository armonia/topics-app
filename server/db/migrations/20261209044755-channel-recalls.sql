-- 20261209044755-channel-recalls.sql
--
-- THE QUESTIONS BORN IN A CHANNEL THAT STILL OWE AN ANSWER BACK THERE.
--
-- A message that reaches a chat from a messaging channel carries the place it
-- came from. Until the chat's turn ends with an answer, the place is owed that
-- answer (`lib/channel-recall.ts`). One row per owed place, deleted in the same
-- step that posts the answer.
--
--   session_key  the chat the question went to.
--   platform     the channel's platform, as the bridge command names it.
--   channel      the channel id on that platform.
--   thread       the thread inside it, empty when the question was not in one.
--   created_at   ISO time of the question: only an answer written after it counts.
CREATE TABLE IF NOT EXISTS channel_recalls (
  session_key TEXT NOT NULL,
  platform    TEXT NOT NULL,
  channel     TEXT NOT NULL,
  thread      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  PRIMARY KEY (session_key, platform, channel, thread)
);
