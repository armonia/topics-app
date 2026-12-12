-- After the handover (rule R34): the external scheduler runs nothing any more,
-- so Topics no longer copies its runs (`cron_runs`) and no job is on trial.
--
-- A job still marked `shadow` was never taken over: it is turned off, never
-- started, so nothing runs twice or runs without a person choosing it.
-- `scheduled_job_handovers` stays: it is the record of who took each job over.
UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, next_run_zone = NULL
  WHERE shadow = 1 AND deleted_at IS NULL;
DROP TABLE IF EXISTS scheduled_shadow_runs;
DROP TABLE IF EXISTS cron_runs;
ALTER TABLE scheduled_jobs DROP COLUMN shadow;
