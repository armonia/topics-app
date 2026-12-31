-- 20261229090000-plan-version-comments.sql
--
-- The conversation of a version (the milestone card of the board). A version is
-- a project and a title, as for its date and its end (`plan-version-state`): one
-- made only of cards with no area has no milestone row to hang a comment on.
-- Additive: dropping the table leaves the plan untouched.
CREATE TABLE IF NOT EXISTS plan_version_comments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  author TEXT NOT NULL,
  content TEXT NOT NULL,
  media TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_version_comments_version
  ON plan_version_comments(project_id, title_key, created_at);
