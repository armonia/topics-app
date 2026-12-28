-- 20261228130000-automation-workflows.sql
--
-- A workflow is an automation made of steps (change automazioni-pannello-unico).
-- The run keeps its own copy of the steps and where it is, so a job rewritten
-- meanwhile does not change what the person is about to approve.
-- bell_at: when the failure of a run was put on the bell, so it is put there once.
-- A revert of the code leaves both columns unread.
ALTER TABLE scheduled_job_runs ADD COLUMN workflow_json TEXT;
ALTER TABLE scheduled_job_runs ADD COLUMN bell_at TEXT;
