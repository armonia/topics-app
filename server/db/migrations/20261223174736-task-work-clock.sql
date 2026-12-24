-- THE WORK CLOCK OF A CARD, and the estimate it left with.
--
-- `agent_ms` grew only when a turn CLOSED, and only for a turn that ran on this
-- machine: a card on its first turn, or on another machine, read zero for hours.
-- `work_since` is the start of the open stretch (NULL = the clock is stopped):
-- worked so far = agent_ms + (now - work_since). While a run waits for a person
-- or is frozen the clock is stopped and `work_held_at` says since when.
--
-- The estimate is written ONCE, when the first turn starts, and never again. A
-- card that left before this column keeps NULL: it has no first estimate.
ALTER TABLE tasks ADD COLUMN work_since TEXT;
ALTER TABLE tasks ADD COLUMN work_held_at TEXT;
ALTER TABLE tasks ADD COLUMN work_hold_reason TEXT CHECK (work_hold_reason IN ('question', 'permission', 'load'));
ALTER TABLE tasks ADD COLUMN estimate_first_ms INTEGER;
ALTER TABLE tasks ADD COLUMN estimate_revise_at_ms INTEGER;
ALTER TABLE tasks ADD COLUMN estimate_revised_ms INTEGER;

-- The same estimate for a sub-agent, written when it is born.
ALTER TABLE subagents ADD COLUMN estimate_first_ms INTEGER;
ALTER TABLE subagents ADD COLUMN estimate_revise_at_ms INTEGER;
ALTER TABLE subagents ADD COLUMN estimate_revised_ms INTEGER;

-- What happened on that clock: the estimate at departure, its one revision, and
-- every stop and restart with the work done by then.
CREATE TABLE IF NOT EXISTS task_work_marks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('estimate', 'revision', 'hold', 'resume')),
  worked_ms INTEGER NOT NULL,
  estimate_ms INTEGER,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_work_marks_task ON task_work_marks(task_id, id);
