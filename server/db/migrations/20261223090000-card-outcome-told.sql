-- What each chat was already told about the cards it opened, so a restart does not wake it again with the same news.
CREATE TABLE IF NOT EXISTS card_outcome_told (
  session_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  facts TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_key, task_id)
);
