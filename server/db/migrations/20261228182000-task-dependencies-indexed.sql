-- The view answers a question about one card from the indexes. With UNION the
-- database had to put every card in order first, to drop the repeated pairs: on
-- a board of 10,500 cards each question read them all (25 to 200 ms, dozens of
-- times a round), and the dispatcher never rested (28/12). A pair written in
-- both places is still told once.
DROP VIEW IF EXISTS task_dependencies;
CREATE VIEW task_dependencies AS
  SELECT id AS task_id, blocked_by_task_id AS blocker_id FROM tasks
   WHERE blocked_by_task_id IS NOT NULL AND blocked_by_task_id <> ''
  UNION ALL
  SELECT b.task_id, b.blocker_id FROM task_blockers b
   WHERE NOT EXISTS (SELECT 1 FROM tasks x WHERE x.id = b.task_id AND x.blocked_by_task_id = b.blocker_id);
