-- Before it lets a checkout go, the collector asks who still needs it: the sub-agents that
-- may be resumed, the attempts on that checkout, the cards delivered from its branch. None of
-- the three had an index, and with four hundred checkouts a round read ten thousand
-- sub-agents, five thousand attempts and eleven thousand cards for each (1/1/2027).
CREATE INDEX IF NOT EXISTS idx_subagents_ended ON subagents(ended_at);
CREATE INDEX IF NOT EXISTS idx_task_attempts_worktree ON task_attempts(worktree_id) WHERE worktree_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_delivery_branch ON tasks(delivery_branch) WHERE delivery_branch IS NOT NULL;
