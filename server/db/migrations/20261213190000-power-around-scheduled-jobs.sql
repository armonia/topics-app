-- Power around scheduled jobs: two opt-in settings, both inert until set.
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- pre_job_awake_minutes: keep-awake also holds the idle-sleep assertion this
-- many minutes before the next scheduled job (see server/services/power-schedule.ts).
-- NULL = 0 = off. schedule_wake_enabled: on macOS, a one-shot pmset wake before
-- the next scheduled job, through sudo -n only. NULL = off.
ALTER TABLE app_settings ADD COLUMN pre_job_awake_minutes INTEGER;
ALTER TABLE app_settings ADD COLUMN schedule_wake_enabled INTEGER;
