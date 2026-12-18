-- 20261216150000-tasks-memory-waiters-index.sql: the memory queue reads only its waiters.
-- The dispatch memory queue (server/services/dispatch-memory-queue.ts) is rebuilt
-- after every dispatch tick and every run that ends. It hydrated EVERY todo root of
-- EVERY board (labels, blockers, comments) to keep the few cards waiting for memory:
-- under CPU contention after a wake (16/12/2026, load1 6-63) that read alone crossed
-- one second on the loop (`[LAG]` profile notifyMemoryQueue -> all). The partial
-- index holds only those waiters (server/lib/task-timer-reads.ts, MEMORY_WAITER_IDS_SQL).
-- Only the error in the predicate: with `archived = 0` in it the planner still
-- preferred idx_tasks_archived, every live card (the query keeps the other cuts
-- out of index selection with a unary `+`).
CREATE INDEX IF NOT EXISTS idx_tasks_memory_waiters ON tasks(dispatch_state, parent_task_id)
  WHERE dispatch_error = 'waiting-memory';
