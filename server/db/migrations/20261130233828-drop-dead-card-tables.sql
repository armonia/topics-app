-- 20261130233828-drop-dead-card-tables.sql
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- Three tables nobody reads or writes (change card-forma-minima):
--   task_dependencies         born with 001, never written. A card waits for
--                             another through tasks.blocked_by_task_id.
--   scheduled_cards,
--   scheduled_card_instances  copied into scheduled_jobs and scheduled_job_runs
--                             by 20261121105631, which left the originals only
--                             for a revert of that code.
--
-- The instances go first: they reference scheduled_cards.
DROP TABLE IF EXISTS scheduled_card_instances;
DROP TABLE IF EXISTS scheduled_cards;
DROP TABLE IF EXISTS task_dependencies;
