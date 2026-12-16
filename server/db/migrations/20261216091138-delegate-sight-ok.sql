-- 20261216091138-delegate-sight-ok.sql: a board may let an independent reviewer give the sight-ok.
-- Off by default. Only a person can turn it on (the settings route answers 403 to an agent).
ALTER TABLE board_settings ADD COLUMN delegate_sight_ok INTEGER NOT NULL DEFAULT 0;
