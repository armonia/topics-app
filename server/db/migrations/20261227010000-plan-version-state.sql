-- A closed version. Its milestones say `done` too; a version made only of cards
-- with no area has no milestone to say it on.
CREATE TABLE IF NOT EXISTS plan_closed_versions (
  project_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  closed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, title_key)
);

-- The date of a version made only of cards with no area (no milestone to hold it).
CREATE TABLE IF NOT EXISTS plan_version_dates (
  project_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  target_date TEXT NOT NULL,
  PRIMARY KEY (project_id, title_key)
);
