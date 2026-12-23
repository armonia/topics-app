-- Sub-agent spend ceilings in the unit the person chooses (card af683036).
-- NULL = the built-in default of the unit (percent of an account's week).
ALTER TABLE app_settings ADD COLUMN subagent_cap_unit TEXT;
ALTER TABLE app_settings ADD COLUMN subagent_child_cap REAL;
ALTER TABLE app_settings ADD COLUMN subagent_chain_cap REAL;
ALTER TABLE app_settings ADD COLUMN subagent_parent_cap REAL;

-- One "unblock" of a parent chat: its ceilings are multiplied by 1 + steps for 24 hours.
CREATE TABLE IF NOT EXISTS subagent_cap_raise (
  parent_session_key TEXT PRIMARY KEY,
  steps INTEGER NOT NULL,
  raised_at INTEGER NOT NULL
);
