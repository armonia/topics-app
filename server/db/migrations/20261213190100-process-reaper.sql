-- The opt-in process reaper (server/lib/process-reaper.ts).
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- process_reaper_json: the reaper settings as one JSON object. NULL = the
-- defaults, and the defaults keep the reaper OFF: nothing is ever signalled
-- until a person turns it on.
ALTER TABLE app_settings ADD COLUMN process_reaper_json TEXT;
