-- What the timed worktree cleanup does: 'list' (work out the plan and log it) |
-- 'remove' (act on it). NULL = never touched = 'list'.
ALTER TABLE app_settings ADD COLUMN worktree_gc_mode TEXT;
