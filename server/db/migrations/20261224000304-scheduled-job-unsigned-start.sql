-- Who let a scheduled job start (PERMPOL-08).
--   NULL = the person (or a job from before this column): nothing more is checked.
--   JSON = no signature of the person: `{"policy":…,"digest":…}` names the permission
--          policy the action was judged under and the action it was judged on;
--          `{}` = nobody judged it, so it does not start.
ALTER TABLE scheduled_jobs ADD COLUMN unsigned_start TEXT;
-- The action a run started with: its retries send this one, whatever the job says by then (PERMPOL-08).
ALTER TABLE scheduled_job_runs ADD COLUMN action_json TEXT;
