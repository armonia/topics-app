-- 20261215223600-task-topic-id.sql
--
-- tasks.topic_id: THE chat of a card, stable (openspec/changes/card-is-a-chat, KANBAN-150).
--
-- `assigned_topic_id` names the chat of the CURRENT run and is cleared on
-- every requeue and every park in backlog, so a card loses its conversation:
-- 7,107 done cards had no chat left on 16/12. `topic_id` is written once (the
-- first launch, or this backfill) and never cleared.
--
-- One chat belongs to one card at most (partial unique index). Before this
-- column a card that reused its blocker's context ran IN the blocker's chat
-- (`reuse_blocker_context`), so a chat may have served two cards: the card
-- that opened it first keeps it, the other stays NULL.
--
-- Backfill order, per card, only chats that still exist:
--   1. assigned_topic_id;
--   2. the SELECTED attempt (`selected_at`, the delivery of a fan-out: the
--      highest idx is only the last one launched, often a loser);
--   3. the most recent attempt by created_at (sequential runs, no fan-out).
ALTER TABLE tasks ADD COLUMN topic_id TEXT;

WITH candidate AS (
  SELECT t.id AS task_id, t.created_at AS created_at,
    COALESCE(
      (SELECT p.id FROM topics p WHERE p.id = t.assigned_topic_id),
      (SELECT a.topic_id FROM task_attempts a JOIN topics p ON p.id = a.topic_id
        WHERE a.task_id = t.id AND a.selected_at IS NOT NULL
        ORDER BY a.selected_at DESC, a.idx DESC LIMIT 1),
      (SELECT a.topic_id FROM task_attempts a JOIN topics p ON p.id = a.topic_id
        WHERE a.task_id = t.id
        ORDER BY a.created_at DESC, a.idx DESC LIMIT 1)
    ) AS topic_id
  FROM tasks t
),
owner AS (
  SELECT task_id, topic_id,
    ROW_NUMBER() OVER (PARTITION BY topic_id ORDER BY created_at, task_id) AS rank_in_topic
  FROM candidate WHERE topic_id IS NOT NULL
)
UPDATE tasks SET topic_id = (SELECT o.topic_id FROM owner o WHERE o.task_id = tasks.id AND o.rank_in_topic = 1)
WHERE topic_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_topic_id ON tasks(topic_id) WHERE topic_id IS NOT NULL;
