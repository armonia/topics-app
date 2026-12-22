-- «Approva per me»: the permission policy lives next to the legacy autonomy level.
-- `topics.autonomy_level` has a CHECK on three values that cannot be widened
-- without rebuilding the table, so the new axis is a separate nullable column.
--   NULL = follow the default (topic -> project -> app setting -> 'review').
-- Values: 'review' | 'ask' | 'auto-apply' | 'yolo'.
ALTER TABLE topics ADD COLUMN permission_policy TEXT;
ALTER TABLE projects ADD COLUMN permission_policy TEXT;
-- Plain-words rules handed to the reviewer ("ask me before every deploy").
ALTER TABLE projects ADD COLUMN permission_rules TEXT;
ALTER TABLE app_settings ADD COLUMN default_permission_policy TEXT;

-- Existing topics are written explicitly, not left to the column default:
--   ask                        -> 'ask'   (a choice somebody made)
--   yolo chosen on a chat      -> 'yolo'  (idem; a card agent's topic is not a choice)
--   auto-apply and card agents -> NULL    (they follow the new default)
UPDATE topics SET permission_policy = 'ask' WHERE autonomy_level = 'ask';
UPDATE topics SET permission_policy = 'yolo'
 WHERE autonomy_level = 'yolo'
   AND id NOT IN (SELECT assigned_topic_id FROM tasks WHERE assigned_topic_id IS NOT NULL);

-- Grants scoped to one project ("Consenti sempre in questo progetto").
CREATE TABLE IF NOT EXISTS project_tool_grants (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  pattern TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by_session TEXT,
  PRIMARY KEY (project_id, pattern)
);

-- topics.system_prompt stays the last column (see 20261222132234-topic-prompt-last-column.sql, DBSLOW-07).
ALTER TABLE topics ADD COLUMN system_prompt_moved TEXT;
UPDATE topics SET system_prompt_moved = system_prompt;
ALTER TABLE topics DROP COLUMN system_prompt;
ALTER TABLE topics RENAME COLUMN system_prompt_moved TO system_prompt;
