-- The answers to a hub project's weekly budget brake (USAGE-33): one row per
-- hub project someone answered for. The budget itself stays on the hub; this
-- only remembers what a person chose when the brake fired.
--  - `raised_pct` / `raised_until`: "Raise the cap to X% until the end of the
--    week". Past `raised_until` (epoch ms) the row is ignored and the hub's cap
--    (or the default) holds again: nothing has to run to expire it.
--  - `pass_once`: "Continue this time", the number of refused turns still
--    allowed through. Each pass consumes one.
CREATE TABLE IF NOT EXISTS hub_budget_overrides (
  project       TEXT PRIMARY KEY,
  raised_pct    REAL,
  raised_until  INTEGER,
  pass_once     INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL
);
