-- 20261212080000-mail-rule-chat-action.sql
--
-- A rule action can now deliver a mail into a chat (kind 'chat', the param is the chat's session key),
-- and so can a reply to a mail an agent sent. SQLite cannot alter a CHECK, so the table is rebuilt with
-- the wider list; the rows and the unique key (what makes an action happen once) are kept as they are.
CREATE TABLE mail_rule_actions_next (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id        TEXT NOT NULL,
  rule_name      TEXT NOT NULL,
  mailbox        TEXT NOT NULL,
  message_row_id INTEGER NOT NULL,
  sender         TEXT NOT NULL,
  provider_id    TEXT NOT NULL,
  action_index   INTEGER NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('alert', 'card', 'draft', 'chat')),
  param          TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  detail         TEXT,
  created_at     TEXT NOT NULL,
  done_at        TEXT,
  UNIQUE (rule_id, message_row_id, action_index)
);
INSERT INTO mail_rule_actions_next SELECT id, rule_id, rule_name, mailbox, message_row_id, sender, provider_id, action_index, kind, param, status, detail, created_at, done_at FROM mail_rule_actions;
DROP TABLE mail_rule_actions;
ALTER TABLE mail_rule_actions_next RENAME TO mail_rule_actions;
CREATE INDEX IF NOT EXISTS idx_mail_rule_actions_status ON mail_rule_actions(status, id);
