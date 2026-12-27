-- PLACEMENT TRIAGE: a card is placed (version, branch, what it waits for,
-- duplicate) when it is born and when it changes. Additive: dropping these
-- leaves board and Plan untouched.

-- Cards to look at. Filled by triggers, so no writer can forget it.
CREATE TABLE IF NOT EXISTS triage_queue (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  queued_at TEXT NOT NULL
);

-- What the model last read of a card: an unchanged card is not asked again.
CREATE TABLE IF NOT EXISTS triage_seen (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL
);

-- Every choice, with its one line of why and what it takes to undo it.
-- `subject` is what the choice is about: a rejected one is never made again.
CREATE TABLE IF NOT EXISTS triage_decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('version', 'branch', 'dependency', 'duplicate', 'new_version', 'close_version', 'move_date')),
  subject TEXT NOT NULL,
  value TEXT NOT NULL,
  previous TEXT,
  reason TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'applied', 'rejected', 'undone', 'stale')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_triage_decisions_board ON triage_decisions(project_id, state);
CREATE INDEX IF NOT EXISTS idx_triage_decisions_task ON triage_decisions(task_id);

-- A closed version. Its milestones say `done` too; a version made only of cards
-- with no area has no milestone to say it on.
CREATE TABLE IF NOT EXISTS plan_closed_versions (
  project_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  closed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, title_key)
);

-- The modes of each choice, as JSON, beside the other rules of the workflow.
ALTER TABLE board_workflow_rules ADD COLUMN triage TEXT;

CREATE TRIGGER IF NOT EXISTS triage_card_born AFTER INSERT ON tasks
WHEN NEW.archived = 0
BEGIN
  INSERT INTO triage_queue (task_id, queued_at) VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(task_id) DO UPDATE SET queued_at = excluded.queued_at;
END;

CREATE TRIGGER IF NOT EXISTS triage_card_changed
AFTER UPDATE OF text, description, status, project_id, archived, parent_task_id, blocked_by_task_id, wake_at, landing_state, deploy_state ON tasks
WHEN NEW.text IS NOT OLD.text OR NEW.description IS NOT OLD.description OR NEW.status IS NOT OLD.status
  OR NEW.project_id IS NOT OLD.project_id OR NEW.archived IS NOT OLD.archived OR NEW.parent_task_id IS NOT OLD.parent_task_id
  OR NEW.blocked_by_task_id IS NOT OLD.blocked_by_task_id OR NEW.wake_at IS NOT OLD.wake_at
  OR NEW.landing_state IS NOT OLD.landing_state OR NEW.deploy_state IS NOT OLD.deploy_state
BEGIN
  INSERT INTO triage_queue (task_id, queued_at) VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(task_id) DO UPDATE SET queued_at = excluded.queued_at;
END;

-- A finished card frees the ones that wait for it: they are read again.
CREATE TRIGGER IF NOT EXISTS triage_blocker_finished AFTER UPDATE OF status ON tasks
WHEN NEW.status = 'done' AND OLD.status IS NOT 'done'
BEGIN
  INSERT INTO triage_queue (task_id, queued_at)
  SELECT d.task_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM task_dependencies d WHERE d.blocker_id = NEW.id
  ON CONFLICT(task_id) DO UPDATE SET queued_at = excluded.queued_at;
END;

-- A new version is a new place: the cards with none are read again.
CREATE TRIGGER IF NOT EXISTS triage_version_opened AFTER INSERT ON plan_milestones
BEGIN
  DELETE FROM triage_seen WHERE task_id IN (
    SELECT t.id FROM tasks t JOIN plan_areas a ON a.project_id = t.project_id AND a.id = NEW.area_id
     WHERE t.archived = 0 AND t.status != 'done' AND t.id NOT IN (SELECT task_id FROM plan_task_links)
       AND t.id NOT IN (SELECT task_id FROM plan_loose_cards));
  INSERT INTO triage_queue (task_id, queued_at)
  SELECT t.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM tasks t JOIN plan_areas a ON a.project_id = t.project_id AND a.id = NEW.area_id
   WHERE t.archived = 0 AND t.status != 'done' AND t.id NOT IN (SELECT task_id FROM plan_task_links)
     AND t.id NOT IN (SELECT task_id FROM plan_loose_cards)
  ON CONFLICT(task_id) DO UPDATE SET queued_at = excluded.queued_at;
END;

-- The cards already open are read once.
INSERT OR IGNORE INTO triage_queue (task_id, queued_at)
SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM tasks WHERE archived = 0 AND status != 'done';
