-- 20261226154000-subagent-pinned-local.sql
--
-- `machine: "local"` on a spawn_agent child. A child still waiting for a place
-- on this computer may leave for a paired node (SUBAGENT-42), except one whose
-- caller asked for this machine, and that has to survive a restart.
ALTER TABLE subagents ADD COLUMN pinned_local INTEGER;
