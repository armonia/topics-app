-- The history of a job's runs, read by when they closed (DBSLOW-10): the failure
-- streak, the alert for broken jobs and the hourly-and-younger reads of the
-- schedule walked every run of the job, or the whole table (128k rows).
CREATE INDEX IF NOT EXISTS scheduled_job_runs_job_finished ON scheduled_job_runs(job_id, finished_at);
CREATE INDEX IF NOT EXISTS scheduled_job_runs_finished ON scheduled_job_runs(finished_at);
