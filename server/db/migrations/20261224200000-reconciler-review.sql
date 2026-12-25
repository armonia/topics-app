-- The reviewer of the card reconciler (KANBAN-RECON-05) and the one count of
-- the send-backs (KANBAN-RECON-06). Both are read only on boards whose
-- reconciler is "on"; like the reconciler's other tables, no foreign keys.

-- One row per delivered commit: the primary key is what allows one reviewer per delivery.
CREATE TABLE IF NOT EXISTS card_reviews (
  card_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'pass', 'reject', 'person', 'unmeasured')),
  owner TEXT,
  model TEXT,
  reason TEXT,
  object TEXT,
  proofs TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (card_id, commit_sha)
);

-- One row per send-back by anyone who is not a person.
CREATE TABLE IF NOT EXISTS card_bounce_log (
  card_id TEXT NOT NULL,
  cause TEXT NOT NULL,
  object TEXT NOT NULL,
  commit_sha TEXT,
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_bounce_log_card ON card_bounce_log(card_id);
