-- A card may wait for several cards. `tasks.blocked_by_task_id` stays the first
-- one (every older writer and reader keeps working); the others live here, and
-- `task_dependencies` is the one place that reads them all.
CREATE TABLE IF NOT EXISTS task_blockers (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  blocker_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, blocker_id)
);
CREATE INDEX IF NOT EXISTS idx_task_blockers_blocker ON task_blockers(blocker_id);

CREATE VIEW IF NOT EXISTS task_dependencies AS
  SELECT id AS task_id, blocked_by_task_id AS blocker_id FROM tasks
   WHERE blocked_by_task_id IS NOT NULL AND blocked_by_task_id <> ''
  UNION
  SELECT task_id, blocker_id FROM task_blockers;
