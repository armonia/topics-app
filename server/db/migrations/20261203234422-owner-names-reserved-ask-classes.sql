-- Two settings of the single «waits on a person» rule.
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- owner_names_json: JSON list of the names a card description may put after
-- «aspetta:» to say it is that person's turn. NULL = empty = no name is
-- declared, so the line names nobody and does not count.
-- reserved_ask_classes_json: JSON list of ask classes (`shared/ask-class.ts`).
-- NULL = empty = a `human_ask` needs no class. Non-empty = a `human_ask`
-- without a valid class is refused with a 400.
ALTER TABLE app_settings ADD COLUMN owner_names_json TEXT;
ALTER TABLE app_settings ADD COLUMN reserved_ask_classes_json TEXT;
