-- 20261216225946-board-list-indexes.sql
--
-- Two reads of the project board list (`GET /api/boards/:id/tasks?doneLimit=120`)
-- walked every row of a set to keep a handful. Measured on the biggest real
-- board (203 cards, 151,794 comments in the database, 2026-12-16).
--
-- 1. The slides of each card (`previewImagesFor`, services/tasks/shared-previews.ts):
--      SELECT task_id, media FROM task_comments
--       WHERE task_id IN (SELECT value FROM json_each(?)) AND media IS NOT NULL
--       ORDER BY created_at ASC, rowid ASC
--    Through idx_task_comments_task SQLite loaded every comment of every listed
--    card to test `media`: 18,509 rows, 40 of them with media, 6.8 of the 49 ms
--    of the list. PARTIAL, so it holds only the 817 comments with media and no
--    other query can take it; COVERING (media is in the key), so the read never
--    touches the table.
CREATE INDEX IF NOT EXISTS idx_task_comments_media
  ON task_comments(task_id, created_at, media)
  WHERE media IS NOT NULL;

-- 2. The last 50 closed cards with agent time of each board, which the board
--    keeps past the done cap for the countdown (`historyCut`,
--    services/tasks/list-filter.ts):
--      SELECT id FROM tasks WHERE archived = 0 AND project_id = ? AND ...
--         AND status = 'done' AND agent_ms > 0
--       ORDER BY completed_at IS NULL, completed_at DESC, kanban_order ASC LIMIT ?
--    In that order the walk stops at the 50th; through idx_tasks_project_status
--    it read and sorted all 1,324 of them (2.1 ms). PARTIAL on the three
--    equalities the query states, so no other read of `tasks` can take it.
CREATE INDEX IF NOT EXISTS idx_tasks_agent_history
  ON tasks(project_id, completed_at IS NULL, completed_at DESC, kanban_order)
  WHERE archived = 0 AND status = 'done' AND agent_ms > 0;
