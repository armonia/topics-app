-- Shadow mode (rule R32): a job marked `shadow` counts its occurrences and
-- writes one `would_run` row each, and launches nothing. It lets the engine be
-- tried on real jobs while another scheduler still runs them.
--
-- The rows live in their own table, not in `scheduled_job_runs`: that table has
-- a CHECK on `status` (a rebuild to widen it would touch every open-run query),
-- and a row that never ran must not look like a run to the history, the
-- delivery or the cap.
ALTER TABLE scheduled_jobs ADD COLUMN shadow INTEGER NOT NULL DEFAULT 0 CHECK (shadow IN (0, 1));

CREATE TABLE IF NOT EXISTS scheduled_shadow_runs (
  id             TEXT PRIMARY KEY,
  job_id         TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
  occurrence_key TEXT NOT NULL,
  scheduled_for  TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'would_run' CHECK (status = 'would_run'),
  created_at     TEXT NOT NULL,
  UNIQUE (job_id, occurrence_key)
);
CREATE INDEX IF NOT EXISTS scheduled_shadow_runs_job ON scheduled_shadow_runs(job_id, scheduled_for);
