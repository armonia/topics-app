-- 20261231230000-topic-reopens.sql
--
-- When a person last brought a chat back from the archive. The automatic
-- archive leaves such a chat open until it has a reply newer than that
-- (TOPIC-DONE-01): reopened only to be read, it was closed again at the next
-- pass, its closing words still being the last ones.
CREATE TABLE IF NOT EXISTS topic_reopens (
  topic_id    TEXT PRIMARY KEY,
  reopened_at TEXT NOT NULL
);
