-- 20261129050000-ci-zero-job-rerun.sql
--
-- How many times the CI runs of the commit a card delivers were asked to run
-- again because they had closed with zero jobs, kept on the card so the ceiling
-- (one every ten minutes, six per commit) survives a restart of the server: the
-- server restarts on every land, and a counter in memory hands out six fresh
-- attempts after each one. See server/services/ci-zero-job-rerun.ts.
ALTER TABLE tasks ADD COLUMN ci_rerun_commit TEXT;
ALTER TABLE tasks ADD COLUMN ci_rerun_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN ci_rerun_at INTEGER NOT NULL DEFAULT 0;
