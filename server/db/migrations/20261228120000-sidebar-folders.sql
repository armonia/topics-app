-- Sidebar folders: an entity of their own, with no directory on disk. The step
-- keyed by this file name turns the old container projects into folders.
-- A folder carries the visibility of a project (org, owner, incognito), so a
-- private container stays private as a folder.
CREATE TABLE IF NOT EXISTS sidebar_folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT,
  icon TEXT,
  parent_id TEXT,
  is_open INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  org_id TEXT,
  owner_person_id TEXT,
  incognito INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- item_key is the sidebar row's id: 'project:<path>', or the id of a chat with no project.
CREATE TABLE IF NOT EXISTS sidebar_folder_items (
  item_key TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
-- The way back (`bun run sidebar-folders:restore`): the projects, the pins and
-- the open windows as they were before the step rewrote them.
CREATE TABLE IF NOT EXISTS sidebar_folders_backup_projects AS SELECT * FROM projects;
CREATE TABLE IF NOT EXISTS sidebar_folders_backup_ui_state AS SELECT * FROM ui_state;
