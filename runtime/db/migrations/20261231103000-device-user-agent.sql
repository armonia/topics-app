-- What a paired device is («Safari, iOS»): the user agent it last showed. Written when it is
-- paired and with `last_seen_at`, so a device paired before this column says it at its next use.
-- NULL = not known yet.
ALTER TABLE devices ADD COLUMN user_agent TEXT;
