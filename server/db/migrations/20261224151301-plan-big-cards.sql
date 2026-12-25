-- BIG CARDS of the Plan: milestones with the same title in one project, one
-- branch per area. Both tables are additive; dropping them leaves board and
-- Plan untouched.

-- A card of a big card that belongs to no area: the branch of its own. One card
-- sits in one place, so linking it to a milestone removes this row.
CREATE TABLE IF NOT EXISTS plan_loose_cards (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- The forecast of each big card, kept ready for readers. `first_eta90` and
-- `brake_*` are memory, not cache: the first estimate is written once and the
-- brake changes at most once a day.
CREATE TABLE IF NOT EXISTS plan_forecasts (
  project_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  first_eta90 TEXT,
  brake_day TEXT,
  brake_label TEXT,
  payload TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, title_key)
);
