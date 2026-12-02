-- 20261130203957-topics-check-paused-pins.sql
--
-- The self-check takes a silent node out of the chosen machines and puts it back
-- when it answers. What a person had chosen (a board's machine, a card's pin) is
-- not forgotten: it is kept here, one row per paused choice, and restored on return.
-- kind = 'board' (ref_id is a project id) or 'card' (ref_id is a task id).
CREATE TABLE IF NOT EXISTS topics_check_paused_pins (
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  paused_at TEXT NOT NULL,
  PRIMARY KEY (kind, ref_id)
);
