-- finished_session_phrases: phrases (one per line or comma separated) a chat ends
-- with to say "this is done, close it". A topic whose LAST message is an assistant
-- reply containing one of them, and that nobody touched for 30 minutes, is archived
-- by the periodic sweep. NULL = built-in defaults, `off` = never archive by phrase.
ALTER TABLE app_settings ADD COLUMN finished_session_phrases TEXT;
