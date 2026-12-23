-- chat-fork-tools
--
-- The tools a branch may use, chosen by whoever makes it (CHAT-FORK-06): a JSON
-- array of names, NULL = no limit, which is every branch made before this.
ALTER TABLE chat_forks ADD COLUMN tools TEXT;
