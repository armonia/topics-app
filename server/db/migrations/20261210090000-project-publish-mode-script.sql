-- 20261210090000-project-publish-mode-script.sql
--
-- Projects that are published by their own script from the local main (not by a
-- push of the card branch) say so: the board's review gate checks the commit
-- is on the local main instead of pushing. Matched by project name, so an
-- installation without such a project is untouched.
UPDATE projects SET publish_mode = 'publish-script' WHERE LOWER(name) LIKE '%jarvis%' AND publish_mode = 'github';
