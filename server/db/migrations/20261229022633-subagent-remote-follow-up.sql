-- 20261229022633-subagent-remote-follow-up.sql
--
-- Il prefisso è un timestamp UTC (YYYYMMDDHHMMSS), non un contatore: è quello
-- che rende impossibile la collisione fra card in parallelo. Non rinominarlo.
--
-- Scrivi qui SOTTO cosa cambia e perché. Poi:
--   bun run check:migrations

-- A child on a paired node can outlive a silent node and accept a follow-up.
-- remote_silent_since: when the node first stopped answering about the run, so
--   the wait survives a restart of this server.
-- remote_mandate: what the child was asked, follow-ups appended; a follow-up
--   starts a new run on the node and has to tell it again.
-- subagent_remote_spend.run_id: the node reports usage per run, so the rise is
--   measured within one run.
ALTER TABLE subagents ADD COLUMN remote_silent_since INTEGER;
ALTER TABLE subagents ADD COLUMN remote_mandate TEXT;
ALTER TABLE subagent_remote_spend ADD COLUMN run_id TEXT;
