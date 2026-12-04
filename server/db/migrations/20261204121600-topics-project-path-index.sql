-- The dispatcher asks for the distinct chat folders several times a second
-- (`dispatchExtraPaths`, one call per project lookup). Without an index the
-- query scans the whole `topics` table, whose rows carry system prompts and
-- browser state (73 MB for 7.5k rows): profiled 2026-12-04 at ~12% of a core on
-- an idle server. The covering index answers it from a few pages.
CREATE INDEX IF NOT EXISTS idx_topics_project_path ON topics(project_path);
