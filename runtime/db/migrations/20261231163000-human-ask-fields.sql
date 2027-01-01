-- How a question for a person is said, beside `human_ask` (`tasks/ask-fields.ts`).
--
-- JSON `{"ask": "<the question they belong to>", "short": "…", "yes": "…", "kind": "choice", "topic": "…",
-- "options": ["A (consigliata)", "B"], "by": "agent:…"}`. The question travels with its fields on purpose: a
-- `human_ask` rewritten by anybody (a later delivery, the system's own line) no longer matches, and the old sentences
-- and buttons are not shown under a new question. No writer of `human_ask` has to remember them.
ALTER TABLE tasks ADD COLUMN human_ask_fields TEXT;
