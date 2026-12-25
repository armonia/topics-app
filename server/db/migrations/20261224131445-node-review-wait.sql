-- 20261224131445-node-review-wait.sql
--
-- THE CEILING OF THE WAIT BEFORE REVIEW, ON THE CARD ROW.
--
-- A delivery from another machine waits for GitHub's CI or for one of the
-- measuring slots before it enters review. Kept in memory, the ceiling of that
-- wait started over at every restart and a card could wait for hours.
-- `review_wait_key` names the round (`<node run>:<delivered commit>`), so a new
-- delivery gets a fresh ceiling; `review_wait_until` is the ISO instant it ends.
ALTER TABLE tasks ADD COLUMN review_wait_key TEXT;
ALTER TABLE tasks ADD COLUMN review_wait_until TEXT;
