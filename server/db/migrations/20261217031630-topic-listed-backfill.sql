-- 20261217031630-topic-listed-backfill.sql: the chats that already existed are listed too.
--
-- 20261214203457-topic-listed added `listed` and left every existing row at 0,
-- so the chats handed over before it (opened by an agent, worked on, never
-- given a tab) stayed invisible in the sidebar. This marks them: a project
-- chat that is not archived and holds at least one message. It skips what the
-- sidebar lists by other means or never lists as a project chat: sub-agents
-- (parent_id), board card sessions (a task points at them, or they run in a
-- worktree) and standalone chats. Bare chats with no
-- message stay 0, tab-driven as TOPIC-09 wants.
UPDATE topics
SET listed = 1
WHERE listed = 0
  AND archived = 0
  AND project_path IS NOT NULL
  AND parent_id IS NULL
  AND worktree_id IS NULL
  AND standalone = 0
  AND NOT EXISTS (
    SELECT 1 FROM tasks k WHERE k.topic_id = topics.id OR k.assigned_topic_id = topics.id
  )
  AND EXISTS (SELECT 1 FROM messages m WHERE m.session_key = topics.session_key);
