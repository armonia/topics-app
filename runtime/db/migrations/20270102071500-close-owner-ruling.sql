-- What the judge said of a wait on the owner they wrote past (CHAT-CLOSE-02). It belongs to one message of
-- theirs, `owner_ruled_message`: `asked`, the agent still asks them for it; `answered`, it does not; empty,
-- the judge could not tell or did not answer. Asked `owner_asks` times so far, the last about the words of the
-- agent at `owner_ruled_said_at` in the chat. A new declaration empties them all.
ALTER TABLE chat_close_declarations ADD COLUMN owner_ruling TEXT CHECK (owner_ruling IN ('asked', 'answered'));
ALTER TABLE chat_close_declarations ADD COLUMN owner_ruled_message TEXT;
ALTER TABLE chat_close_declarations ADD COLUMN owner_ruled_said_at REAL;
ALTER TABLE chat_close_declarations ADD COLUMN owner_asks INTEGER NOT NULL DEFAULT 0;
