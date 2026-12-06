-- How many sent-back notes in 24 hours turn the rework count into a problem in
-- the system health list.
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- NULL = the default, 15.
ALTER TABLE app_settings ADD COLUMN rework_alert_threshold INTEGER;
