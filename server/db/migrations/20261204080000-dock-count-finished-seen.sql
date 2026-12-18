-- Two settings of the single needs-you list.
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- dock_count: what the Dock, the tray, the PWA badge and the push badge count.
-- NULL or 'lit' = the lit subjects, as before. 'needs-you' = the rows of
-- GET /api/needs-you.
-- finished_seen_after_hours: a finished subject with no question older than
-- this many hours becomes seen. NULL or 0 = never.
ALTER TABLE app_settings ADD COLUMN dock_count TEXT;
ALTER TABLE app_settings ADD COLUMN finished_seen_after_hours INTEGER;
