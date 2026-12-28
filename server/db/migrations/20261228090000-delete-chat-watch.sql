-- "Delete forever" reads the whole database to find who else names a file, and
-- the server keeps writing meanwhile. While a deletion watches, these triggers
-- record every row written where a file can be named, and each file is checked
-- against them right before it goes (server/lib/chat-files.ts). Persistent, not
-- TEMP: a write from any connection or process is seen. Outside a deletion the
-- WHEN clause is false and nothing is recorded.
CREATE TABLE IF NOT EXISTS chat_deletion_watch (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_deletion_touched (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  tbl    TEXT NOT NULL,
  row_id INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_cdw_messages_i AFTER INSERT ON messages
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('messages', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_messages_u AFTER UPDATE OF content, media, blocks, tool_calls ON messages
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('messages', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_message_tool_outputs_i AFTER INSERT ON message_tool_outputs
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('message_tool_outputs', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_message_tool_outputs_u AFTER UPDATE ON message_tool_outputs
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('message_tool_outputs', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_tasks_i AFTER INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('tasks', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_tasks_u AFTER UPDATE ON tasks
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('tasks', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_task_comments_i AFTER INSERT ON task_comments
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('task_comments', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_task_comments_u AFTER UPDATE ON task_comments
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('task_comments', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_task_attempts_i AFTER INSERT ON task_attempts
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('task_attempts', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_task_attempts_u AFTER UPDATE ON task_attempts
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('task_attempts', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topic_context_files_i AFTER INSERT ON topic_context_files
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topic_context_files', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topic_context_files_u AFTER UPDATE ON topic_context_files
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topic_context_files', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_scheduled_jobs_i AFTER INSERT ON scheduled_jobs
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('scheduled_jobs', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_scheduled_jobs_u AFTER UPDATE ON scheduled_jobs
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('scheduled_jobs', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_board_memory_i AFTER INSERT ON board_memory
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('board_memory', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_board_memory_u AFTER UPDATE ON board_memory
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('board_memory', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topic_goals_i AFTER INSERT ON topic_goals
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topic_goals', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topic_goals_u AFTER UPDATE ON topic_goals
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topic_goals', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topic_goal_steps_i AFTER INSERT ON topic_goal_steps
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topic_goal_steps', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topic_goal_steps_u AFTER UPDATE ON topic_goal_steps
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topic_goal_steps', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_ui_state_i AFTER INSERT ON ui_state
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('ui_state', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_ui_state_u AFTER UPDATE ON ui_state
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('ui_state', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_memory_i AFTER INSERT ON memory
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('memory', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_memory_u AFTER UPDATE ON memory
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('memory', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topics_i AFTER INSERT ON topics
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topics', NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS trg_cdw_topics_u AFTER UPDATE OF system_prompt ON topics
WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
  INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('topics', NEW.rowid);
END;
