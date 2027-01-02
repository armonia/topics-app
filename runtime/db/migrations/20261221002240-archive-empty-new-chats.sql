-- Archives, once and reversibly (archived = 1), the «New Chat» topics that
-- were never used: no message, no provider session, no queued first message.
-- Native-engine messages are written at the end of a turn, so «empty» is proved
-- on messages + provider_sessions + the per-provider session tables, not on the name alone.
-- Left alone: topics created in the last 24 hours and any topic whose id
-- appears in the saved UI layout (ui_state), i.e. a chat that may be open.
UPDATE topics
   SET archived = 1,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE archived = 0
   AND name = 'New Chat'
   AND COALESCE(initial_message, '') = ''
   AND datetime(created_at) < datetime('now', '-24 hours')
   AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_key = topics.session_key)
   AND NOT EXISTS (SELECT 1 FROM provider_sessions p WHERE p.session_key = topics.session_key)
   AND NOT EXISTS (SELECT 1 FROM claude_code_sessions c WHERE c.session_key = topics.session_key)
   AND NOT EXISTS (SELECT 1 FROM codex_sessions x WHERE x.session_key = topics.session_key)
   AND NOT EXISTS (SELECT 1 FROM muse_sessions s WHERE s.session_key = topics.session_key)
   AND NOT EXISTS (SELECT 1 FROM ui_state u WHERE instr(u.value, topics.id) > 0);
