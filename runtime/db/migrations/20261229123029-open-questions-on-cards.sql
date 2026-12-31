-- A question asked while its card goes on: the row names the card (its chat can
-- change at every attempt), keeps the answer given on the card and says when the
-- agent received it. An answer with no `delivered_at` is still owed to the agent,
-- and a restart finds it here.
ALTER TABLE open_questions ADD COLUMN task_id TEXT;
ALTER TABLE open_questions ADD COLUMN answer TEXT;
ALTER TABLE open_questions ADD COLUMN answer_comment_id TEXT;
ALTER TABLE open_questions ADD COLUMN delivered_at TEXT;
CREATE INDEX IF NOT EXISTS idx_open_questions_task ON open_questions(task_id) WHERE task_id IS NOT NULL;
