-- 20261218183542-task-agent-id.sql
--
-- tasks.agent_id: the registry agent a card runs as. NULL (every card until now) = an
-- ordinary board card, dispatched in its board's worktree. Set = the dispatcher runs the
-- card in that agent's own workspace, with no worktree, the same folder that makes an
-- agent job's chat the agent's. Born from a recurring card job that names an agent.
ALTER TABLE tasks ADD COLUMN agent_id TEXT;
