-- Cap on a background `run_command`: minutes before the wrapper stops it.
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- NULL = the default, 10. 0 = no cap. A command holding a listening port at
-- the deadline is a service and is left running.
ALTER TABLE app_settings ADD COLUMN command_max_minutes INTEGER;
