-- 20261129190000-mail-rules.sql
--
-- Automatic rules on incoming mail (change posta-per-gli-agenti, rule P9).
--
-- `mail_rules`: the ordered rules of a mailbox. The condition and the actions are
-- stored as JSON; the code validates both when a rule is saved.
-- `mail_rule_owed`: one row per received message that the rules still have to look at,
-- written in the transaction of the receiving round (so a message is never lost, and a
-- restart repeats the look, never skips it).
-- `mail_rule_actions`: the history of the actions. The unique key (rule, message, action)
-- is what makes an action happen once: a second look at the same message finds the row
-- and adds nothing. There is no column for a subject or a body of the message.
CREATE TABLE IF NOT EXISTS mail_rules (
  id          TEXT PRIMARY KEY,
  mailbox     TEXT NOT NULL,
  position    INTEGER NOT NULL,
  name        TEXT NOT NULL,
  condition   TEXT NOT NULL,
  actions     TEXT NOT NULL,
  stop        INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mail_rules_box ON mail_rules(mailbox, position);

CREATE TABLE IF NOT EXISTS mail_rule_owed (
  message_row_id INTEGER PRIMARY KEY,
  mailbox        TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mail_rule_actions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id        TEXT NOT NULL,
  rule_name      TEXT NOT NULL,
  mailbox        TEXT NOT NULL,
  message_row_id INTEGER NOT NULL,
  sender         TEXT NOT NULL,
  provider_id    TEXT NOT NULL,
  action_index   INTEGER NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('alert', 'card', 'draft')),
  param          TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  detail         TEXT,
  created_at     TEXT NOT NULL,
  done_at        TEXT,
  UNIQUE (rule_id, message_row_id, action_index)
);
CREATE INDEX IF NOT EXISTS idx_mail_rule_actions_status ON mail_rule_actions(status, id);
