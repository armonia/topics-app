-- The switch for slowing work down while the computer is busy (server/services/machine-heat.ts).
-- NULL = never touched = ON; only an explicit 0 turns it off.
ALTER TABLE app_settings ADD COLUMN heat_control_enabled INTEGER;
