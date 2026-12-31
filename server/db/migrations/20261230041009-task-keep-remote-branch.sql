-- tasks.keep_remote_branch: 1 when the card was approved as superseded with the
-- request to keep its delivery branches on origin (LAND-36). Its pull requests
-- are still closed; no later cleanup of this card deletes those branches.
ALTER TABLE tasks ADD COLUMN keep_remote_branch INTEGER NOT NULL DEFAULT 0;
