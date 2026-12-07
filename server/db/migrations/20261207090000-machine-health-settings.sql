-- 20261207090000-machine-health-settings.sql
--
-- The opt-in machine health features (memory history on disk, backup check)
-- as one JSON object. NULL = every feature off, which is the behaviour before.
ALTER TABLE app_settings ADD COLUMN machine_health_json TEXT;
