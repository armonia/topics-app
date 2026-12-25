-- 20261224143317-subagent-queued-prompt.sql
--
-- Il prefisso è un timestamp UTC (YYYYMMDDHHMMSS), non un contatore: è quello
-- che rende impossibile la collisione fra card in parallelo. Non rinominarlo.
--
-- The prompt of a native sub-agent turn not opened yet. Under the machine-wide
-- turn ceiling a child can wait minutes for its place, and the text existed only
-- in memory: a restart closed the child without a word to its parent.
ALTER TABLE subagents ADD COLUMN queued_prompt TEXT;
