-- 20261201150000-node-run-briefed-at.sql
--
-- The instant the brief of the card's node run was cut. A restart rebuilds the run's slot from the
-- card, and without this a person's comment written after the cut would never be noticed again.
ALTER TABLE tasks ADD COLUMN node_run_briefed_at TEXT;
