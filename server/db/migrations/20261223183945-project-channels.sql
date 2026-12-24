-- A project can hold several chat channels: one row per link, in place of the single projects.channel_chat.
CREATE TABLE project_channels (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  chat       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, chat)
);
INSERT INTO project_channels (project_id, chat, created_at)
  SELECT id, channel_chat, updated_at FROM projects WHERE channel_chat IS NOT NULL AND channel_chat <> '';
-- projects.channel_chat stays, no longer read: going back to the version before keeps its channels.

-- The «not this project» of a person on a proposed link: the same pair is never proposed again.
CREATE TABLE project_link_refusals (
  kind       TEXT NOT NULL CHECK (kind IN ('job', 'channel')),
  subject_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, subject_id, project_id)
);
