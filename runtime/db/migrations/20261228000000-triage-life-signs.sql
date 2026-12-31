-- A rewritten card is a sign of life: the backlog sorter does not park it as quiet.
-- `updated_at` cannot say it, every comment moves that one too.
CREATE TABLE IF NOT EXISTS task_text_edits (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  edited_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS task_text_edited AFTER UPDATE OF text, description ON tasks
WHEN NEW.text IS NOT OLD.text OR NEW.description IS NOT OLD.description
BEGIN
  INSERT INTO task_text_edits (task_id, edited_at) VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(task_id) DO UPDATE SET edited_at = excluded.edited_at;
END;

-- Unreadable answers of the placement model for a queued card: past a few, it waits for a change.
ALTER TABLE triage_queue ADD COLUMN unreadable INTEGER NOT NULL DEFAULT 0;
