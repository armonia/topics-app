-- What the judge said of a wait on the owner they wrote past (CHAT-CLOSE-02): `asked`, the agent's last
-- words still ask them for it; `answered`, they do not. `owner_ruled_at` is the place in the chat of the
-- owner's message it was asked about. Both empty: not asked yet, or nobody answered. A new declaration empties them.
ALTER TABLE chat_close_declarations ADD COLUMN owner_ruling TEXT CHECK (owner_ruling IN ('asked', 'answered'));
ALTER TABLE chat_close_declarations ADD COLUMN owner_ruled_at REAL;
