-- kickoff_rules: project-specific rules appended to the kickoff of the board's
-- cards (gates, script names, repo conventions). NULL = none: the kickoff keeps
-- only the rules that hold for any project.
ALTER TABLE board_settings ADD COLUMN kickoff_rules TEXT;

-- The Topics repository's own board is seeded in TS (MIGRATION_STEPS, db/migration-steps.ts):
-- boards are keyed by projectIdForPath(path), which SQL cannot compute.
