-- 20261212180000-mail-inbox-last-bell.sql
--
-- When the last `watch` bell of a mailbox rang: shown next to the last read, so a
-- dead watcher is visible (the 60 s round still reads, only later).
ALTER TABLE mail_inbox_state ADD COLUMN last_bell_at TEXT;
