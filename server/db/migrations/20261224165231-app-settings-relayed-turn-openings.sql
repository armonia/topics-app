-- relayed_turn_openings: one prefix per line. A chat turn signed with a person's
-- id that opens with one of them was posted by an automation of this installation,
-- so the card count does not read it as that person. NULL = none.
ALTER TABLE app_settings ADD COLUMN relayed_turn_openings TEXT;
