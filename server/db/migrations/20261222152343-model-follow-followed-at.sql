-- When each line followed its current version (services/model-follow.ts).
-- A chat or card hidden at that moment (archived, done) and visible again later
-- is a choice the follow never saw: it moves when its row is older than this.
-- `updated_at` is not it: every later check that settles pending choices
-- rewrites it.
ALTER TABLE model_follow_state ADD COLUMN followed_at TEXT;

-- Backfill: the moves of the line carry the follow time; a line that moved
-- nothing has not been rewritten since it followed, so `updated_at` is it.
UPDATE model_follow_state SET followed_at = COALESCE(
  (SELECT MIN(moved_at) FROM model_follow_moves m WHERE m.line = model_follow_state.line),
  updated_at
);

-- Repair: a check that only settled pending choices wrote `previous = NULL`
-- (claude:sonnet on 22/12). The moves of the line still name it: the bare id,
-- without the runtime prefix and the [1m] suffix.
UPDATE model_follow_state SET previous = (
  SELECT replace(substr(m.from_value, instr(m.from_value, 'claude-' || substr(model_follow_state.line, 8))), '[1m]', '')
  FROM model_follow_moves m
  WHERE m.line = model_follow_state.line AND instr(m.from_value, 'claude-' || substr(model_follow_state.line, 8)) > 0
  ORDER BY m.id LIMIT 1
)
WHERE previous IS NULL AND line LIKE 'claude:%'
  AND EXISTS (SELECT 1 FROM model_follow_moves m WHERE m.line = model_follow_state.line);
