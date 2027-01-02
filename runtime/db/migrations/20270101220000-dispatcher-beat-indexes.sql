-- Every ten seconds the dispatcher asks which cards have a work clock running and which
-- retired cards still name a run on a node. Half a dozen cards answer, and neither question
-- had an index: each one read the whole table, seven thousand cards (1/1/2027).
CREATE INDEX IF NOT EXISTS idx_tasks_work_clock ON tasks(work_since, work_held_at)
  WHERE work_since IS NOT NULL OR work_held_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_node_run ON tasks(node_run_id) WHERE node_run_id IS NOT NULL;
