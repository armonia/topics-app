-- Keep the computer awake while an agent works: the switch, and it starts ON.
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- Card b0dfa33b: while at least one turn is in flight Topics holds an
-- idle-sleep assertion (see server/services/keep-awake.ts). NULL = never
-- touched = ON; only an explicit 0 turns it off. The screen may still go dark.
ALTER TABLE app_settings ADD COLUMN keep_awake_enabled INTEGER;
