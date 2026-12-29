-- "Delete forever" reads the whole database to find who else names a file, and
-- the server keeps writing meanwhile. While a deletion watches, triggers it
-- creates on every table (server/lib/chat-rows.ts) record each row written, and
-- each file is checked against them right before it goes. The triggers go when
-- the deletion ends.
CREATE TABLE IF NOT EXISTS chat_deletion_watch (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_deletion_touched (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  tbl    TEXT NOT NULL,
  row_id INTEGER NOT NULL
);
