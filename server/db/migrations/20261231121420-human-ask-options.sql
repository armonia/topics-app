-- The answers a delivery offers beside its question for the person (`human_ask`).
--
-- JSON `{"ask": "<the question they belong to>", "options": ["A (consigliata)", "B"]}`. The
-- question travels with its options on purpose: a `human_ask` rewritten by anybody
-- (a later delivery, the system's own line) no longer matches, and the old buttons
-- are not drawn under a new question. No writer of `human_ask` has to remember them.
ALTER TABLE tasks ADD COLUMN human_ask_options TEXT;
