-- «Decide» can ring again every few minutes until the person answers.
-- sound_again_min: minutes between rings, NULL = never (the default).
ALTER TABLE notice_preferences ADD COLUMN sound_again_min INTEGER CHECK (sound_again_min IN (2, 5, 15));

-- When the current question of a subject was first announced; NULL when the
-- current epoch is no live question. Written by the attention store alone.
ALTER TABLE subject_attention ADD COLUMN asked_at TEXT;

-- The last round that rang (or fell silent) for a person: one per round, however
-- many questions are open, and it survives a restart.
CREATE TABLE IF NOT EXISTS notice_decide_rings (
  person_id TEXT NOT NULL PRIMARY KEY,
  rang_at   TEXT NOT NULL
);
