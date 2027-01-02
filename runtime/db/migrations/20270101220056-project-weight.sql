-- 20270101220056-project-weight.sql
--
-- The normal weight of each project (USAGE-41). The server reads the
-- consumption tree every few minutes and keeps processor and memory per project,
-- apart for when the project is working and when it is at rest.
CREATE TABLE IF NOT EXISTS project_weight_samples (
  project TEXT    NOT NULL,
  at      INTEGER NOT NULL,
  working INTEGER NOT NULL,
  cpu     REAL    NOT NULL,  -- % of one core
  mem     REAL    NOT NULL   -- MB
);
CREATE INDEX IF NOT EXISTS project_weight_samples_of ON project_weight_samples (project, working, at);
CREATE INDEX IF NOT EXISTS project_weight_samples_last ON project_weight_samples (project, at);

-- One row per project and cause (cpu, mem): since when it is over, and the card
-- opened for it. Kept on disk so a server restart opens no second card.
CREATE TABLE IF NOT EXISTS project_weight_alerts (
  project    TEXT    NOT NULL,
  cause      TEXT    NOT NULL,
  over_since INTEGER,
  last_at    INTEGER NOT NULL,
  card_id    TEXT,
  PRIMARY KEY (project, cause)
);

-- The ceiling a person fixes by hand. Only a person writes here: the machine
-- never raises it.
CREATE TABLE IF NOT EXISTS project_weight_caps (
  project TEXT PRIMARY KEY,
  cpu     REAL,
  mem     REAL
);
