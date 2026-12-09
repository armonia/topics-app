-- Weekly budget brake, second round (USAGE-33).
--  - `hub_budget_overrides.pass_until`: a "continue this time" pass is an
--    answer to a refusal happening now, so it expires (epoch ms). A pass left
--    unused does not let a turn through days later.
--  - `card_actions`: the register of card actions (server/usage/card-actions.ts)
--    that tells the usage hub which project a coordination turn worked for.
--    Only `write` and `read_one` are stored; wide reads never are.
ALTER TABLE hub_budget_overrides ADD COLUMN pass_until INTEGER;

CREATE TABLE IF NOT EXISTS card_actions (
  at         INTEGER NOT NULL,
  task_id    TEXT,
  project_id TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('write', 'read_one')),
  UNIQUE (at, task_id, project_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_card_actions_at ON card_actions(at);
