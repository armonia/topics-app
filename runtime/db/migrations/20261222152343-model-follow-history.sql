-- The versions each line has followed AWAY from, with the time it did
-- (services/model-follow.ts): JSON `[{"from": "claude-opus-5-5", "at": ISO}]`,
-- oldest first, one entry per version, written also when a follow moved
-- nothing. A chat or card hidden at a follow (archived, done) and visible
-- again later sits on one of those versions: it is owed the move to the
-- line's current version when it is older than that follow and was never
-- moved from that version. It replaces `previous`, which kept only the last
-- version left, and was wiped by every check that only settled pending
-- choices. `updated_at` is not the follow time: those checks rewrite it too.
ALTER TABLE model_follow_state ADD COLUMN history TEXT NOT NULL DEFAULT '[]';

-- Repair first: a pending-only check wrote `previous = NULL` (claude:sonnet
-- on 22/12). The moves of the line still name it: the bare id, without the
-- runtime prefix and the [1m] suffix.
UPDATE model_follow_state SET previous = (
  SELECT replace(substr(m.from_value, instr(m.from_value, 'claude-' || substr(model_follow_state.line, 8))), '[1m]', '')
  FROM model_follow_moves m
  WHERE m.line = model_follow_state.line AND instr(m.from_value, 'claude-' || substr(model_follow_state.line, 8)) > 0
  ORDER BY m.id LIMIT 1
)
WHERE previous IS NULL AND line LIKE 'claude:%'
  AND EXISTS (SELECT 1 FROM model_follow_moves m WHERE m.line = model_follow_state.line);

-- Backfill: each line has followed once so far. The moves of the line carry
-- the follow time; a line that moved nothing has not been rewritten since it
-- followed, so its `updated_at` is it.
UPDATE model_follow_state SET history = json_array(json_object(
  'from', previous,
  'at', COALESCE((SELECT MIN(moved_at) FROM model_follow_moves m WHERE m.line = model_follow_state.line), updated_at)
))
WHERE previous IS NOT NULL;

ALTER TABLE model_follow_state DROP COLUMN previous;
