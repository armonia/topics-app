-- The board's preview carousel (shared-previews.ts, previewImagesFor) reads the
-- comments that carry media for a page of cards. idx_task_comments_task made it
-- read EVERY comment of those cards (11,803 rows, 2,633 pages cold on a copy of
-- the live DB) to keep the 23 with media. Partial: only the rows it wants.
CREATE INDEX IF NOT EXISTS idx_task_comments_task_media ON task_comments(task_id, created_at) WHERE media IS NOT NULL;
