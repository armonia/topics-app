-- notice_preferences: where each type of notice goes, per person. The types are
-- the bell's groups (shared/notice-routing.ts). No row is written here: a person
-- with no row has the values below, which are how notices went before this table.
-- person_id is not a foreign key: an installation with no owner row uses 'owner'.
-- quiet_* are the sound's quiet hours, all NULL = none; quiet_tz NULL = the
-- server's own time zone.
CREATE TABLE IF NOT EXISTS notice_preferences (
  person_id    TEXT NOT NULL,
  type         TEXT NOT NULL,
  mac          INTEGER NOT NULL DEFAULT 1 CHECK (mac IN (0,1)),
  phone        INTEGER NOT NULL DEFAULT 1 CHECK (phone IN (0,1)),
  sound        INTEGER NOT NULL DEFAULT 1 CHECK (sound IN (0,1)),
  sound_id     TEXT NOT NULL DEFAULT 'classic',
  sound_volume INTEGER NOT NULL DEFAULT 50 CHECK (sound_volume BETWEEN 0 AND 100),
  sound_repeat INTEGER NOT NULL DEFAULT 1 CHECK (sound_repeat BETWEEN 1 AND 5),
  quiet_from   TEXT,
  quiet_to     TEXT,
  quiet_tz     TEXT,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (person_id, type)
);
