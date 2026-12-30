-- 20261230083000-project-listed.sql
--
-- A project someone created on purpose has its row in the sidebar before any
-- window opens it (PROJECT-LISTED-01). The rows already there keep their rule:
-- they show while a tab, a pin, a closed row or a chat holds them.
ALTER TABLE projects ADD COLUMN listed INTEGER NOT NULL DEFAULT 0;
