-- Sidebar folders: an entity of their own, with no directory on disk. The step
-- keyed by this file name turns the old container projects into folders.
CREATE TABLE IF NOT EXISTS sidebar_folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT,
  icon TEXT,
  parent_id TEXT,
  is_open INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- item_key is the sidebar row's id: 'project:<path>', or the id of a chat with no project.
CREATE TABLE IF NOT EXISTS sidebar_folder_items (
  item_key TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
