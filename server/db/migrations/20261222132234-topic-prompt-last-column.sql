-- topic-prompt-last-column
--
-- SQLite stores a row's columns in order: every column declared AFTER a large
-- value sits behind that value's overflow pages, and reading it walks the whole
-- chain. `system_prompt` was the 8th of 28, so each topic scan paid for every
-- prompt even without selecting it (DBSLOW-07). It now sits last.
--
-- A migration that adds a column to `topics` must repeat these four statements,
-- or the new column lands behind the prompt again (the DBSLOW-07 test says so).
-- Names and types are unchanged: older code reads and writes this schema as is.
ALTER TABLE topics ADD COLUMN system_prompt_moved TEXT;
UPDATE topics SET system_prompt_moved = system_prompt;
ALTER TABLE topics DROP COLUMN system_prompt;
ALTER TABLE topics RENAME COLUMN system_prompt_moved TO system_prompt;
