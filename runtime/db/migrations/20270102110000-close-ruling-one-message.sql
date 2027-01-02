-- What the judge says of a wait on the owner belongs to one message of theirs (CHAT-CLOSE-02), `owner_ruled_message`:
-- `asked`, the agent still asks them for it; `answered`, it does not; empty, the judge could not tell. Asked
-- `owner_asks` times so far, the last about the words of the agent at `owner_ruled_said_at` in the chat. A new
-- declaration empties them all. What was ruled before does not say on which message: it is asked again.
-- `owner_ruled_at` stays, unread: the server of the version before still reads it after a rollback.
ALTER TABLE chat_close_declarations ADD COLUMN owner_ruled_message TEXT;
ALTER TABLE chat_close_declarations ADD COLUMN owner_ruled_said_at REAL;
ALTER TABLE chat_close_declarations ADD COLUMN owner_asks INTEGER NOT NULL DEFAULT 0;
UPDATE chat_close_declarations SET owner_ruling = NULL, owner_ruled_at = NULL;
