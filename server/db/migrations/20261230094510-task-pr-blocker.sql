-- A card can wait for a pull request to be merged before it is dispatched: `blocked_by_task_id` names a card only.
ALTER TABLE tasks ADD COLUMN blocked_by_pr INTEGER;
