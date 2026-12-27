-- Who reported a fault card (BOARD-CURE-01). One card stands for the same fault
-- on several runners: it closes only when every reporter has recovered.
-- `born_id` is the card id that reporter was given; it may since have been
-- absorbed into `task_id`, and the reporter keeps calling with it.
CREATE TABLE IF NOT EXISTS task_fault_reporters (
  task_id TEXT NOT NULL,
  born_id TEXT NOT NULL,
  reporter_key TEXT NOT NULL,
  recovered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, reporter_key)
);
CREATE INDEX IF NOT EXISTS idx_task_fault_reporters_born ON task_fault_reporters(born_id);
