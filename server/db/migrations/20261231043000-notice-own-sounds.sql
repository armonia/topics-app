-- notice_own_sounds: the one sound file of a person's own, offered beside the
-- generated ones (sound_id 'own' in notice_preferences). The client converts
-- any audio file to a short mono WAV first, so a row stays under half a megabyte.
-- person_id is the same key as notice_preferences, not a foreign key.
CREATE TABLE IF NOT EXISTS notice_own_sounds (
  person_id  TEXT NOT NULL PRIMARY KEY,
  name       TEXT NOT NULL,
  wav        BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
