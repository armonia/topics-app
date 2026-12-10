-- 20261210060000-project-publish-mode.sql
--
-- How a project's delivered branch is published: `github` (the board pushes the
-- branch to origin and opens the pull request), `publish-script` (the work is
-- published by the project's own script from the local main: the board only
-- checks the commit is on main) or `none` (nothing to publish).
ALTER TABLE projects ADD COLUMN publish_mode TEXT NOT NULL DEFAULT 'github';
