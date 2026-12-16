-- 20261216091138-delegate-sight-ok.sql: a board may let an independent reviewer give the sight-ok.
-- Off by default. The settings route answers 403 to a request carrying an agent credential; a local request with the interface mark can still flip it (the known limit of the comments, closed by card-is-a-chat F2).
ALTER TABLE board_settings ADD COLUMN delegate_sight_ok INTEGER NOT NULL DEFAULT 0;
