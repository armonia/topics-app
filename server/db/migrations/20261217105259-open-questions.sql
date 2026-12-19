-- Non-blocking questions an agent pins above its chat (card 468346c5). Unlike an ask_user_question
-- panel they hold no turn: the row stays until the person answers or the agent withdraws it.
CREATE TABLE IF NOT EXISTS open_questions (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_open_questions_topic_status ON open_questions(topic_id, status);
