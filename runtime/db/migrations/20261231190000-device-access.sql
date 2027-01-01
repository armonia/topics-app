-- What a paired device may do: 'full' = everything its person may, any other value = only what is
-- shared with it. The default keeps the devices paired before as they are; a value nobody can read
-- is the narrow one, because every rule asks for = 'full'.
-- The trigger is what an open socket notices: it rereads its principals when `rev` moves.
ALTER TABLE devices ADD COLUMN access TEXT NOT NULL DEFAULT 'full';

CREATE TRIGGER IF NOT EXISTS trg_prev_dev_a AFTER UPDATE OF access ON devices
  BEGIN UPDATE principals_rev SET rev = rev + 1 WHERE singleton = 1; END;
