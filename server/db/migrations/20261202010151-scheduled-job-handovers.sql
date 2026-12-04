-- Leaving shadow mode turns a job on at the next tick (R33), so it is a
-- declared handover: who did it and why stay on record, and survive the job.
CREATE TABLE IF NOT EXISTS scheduled_job_handovers (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id  TEXT NOT NULL,
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL,
  reason  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduled_job_handovers_job ON scheduled_job_handovers(job_id, at);
