-- Ready pull requests that no card of the board carries (the "to merge" view):
-- rewritten by each reconciler pass, `since` kept while the request stays ready.
CREATE TABLE IF NOT EXISTS reconciler_pulls (
  project_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  owner TEXT NOT NULL,
  next_step TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (project_id, number)
);
