-- The class a question for a person was asked under, and the commit on which
-- the scheduled reviewer handed a card to a person.
--
-- The prefix is a UTC timestamp (YYYYMMDDHHMMSS), not a counter: it keeps
-- parallel cards from colliding. Do not rename it.
--
-- human_ask_class: one of `shared/ask-class.ts` (money, public, ...). NULL = the
-- asker declared none (every ask written before this column, and an agent that
-- did not name one); `system` = the server wrote the question itself.
ALTER TABLE tasks ADD COLUMN human_ask_class TEXT;
-- ai_review_person_commit: the delivery commit the scheduled review judged to be
-- a person's. It counts only while it is still the card's delivery commit, so a
-- send-back and a new delivery never inherit a stale verdict.
ALTER TABLE tasks ADD COLUMN ai_review_person_commit TEXT;
