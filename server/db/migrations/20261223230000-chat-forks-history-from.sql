-- chat-forks-history-from
--
-- Where the history of a branch starts when a part of it did not fit the model
-- (CHAT-FORK-07): the instant of its first row. NULL = nothing was left out
-- for room, which is every branch made before this.
ALTER TABLE chat_forks ADD COLUMN history_from TEXT;
