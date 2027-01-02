-- A NOTE BETWEEN AGENTS, marked by whoever writes it: a reviewer verdict, a
-- progress line, a wait. The drawer folds it under «Details» and keeps in view
-- what the person wrote and what asks them something.
--
-- A column and not a `kind`: the land gates and the visual ok read
-- `kind IN ('comment','delivery')`, and a verdict must stay a comment for them.
-- NULL is every row written before the column, and it stays in view.
ALTER TABLE task_comments ADD COLUMN agent_note INTEGER
  CHECK (agent_note IN (0, 1)) DEFAULT NULL;
