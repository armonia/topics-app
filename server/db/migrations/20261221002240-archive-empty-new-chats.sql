-- 20261221002240-archive-empty-new-chats.sql
--
-- Il prefisso è un timestamp UTC (YYYYMMDDHHMMSS), non un contatore: è quello
-- che rende impossibile la collisione fra card in parallelo. Non rinominarlo.
--
-- Scrivi qui SOTTO cosa cambia e perché. Poi:
--   bun run scripts/gen-migrations-manifest.ts   (se hai toccato il nome)
--   bun run check:migrations

-- Archive, once and reversibly (archived = 1, never DELETE), the «New Chat»
-- topics that were born empty and stayed so. Before this change a new chat of a
-- project was a real topic created at EVERY click, and nothing ever closed one
-- left empty: 11 of them in 40 seconds on one project.
--
-- «Empty» is proven on the server, not guessed from the name: no message, no
-- provider session of any engine (the native engine writes its messages at the
-- END of a turn, so a chat mid-first-turn has a session row before it has a
-- message), no initial message. A chat that was ever used keeps
-- one of these and is left alone. Whether a tab is open on it is client state:
-- the client closes the pane of a topic that turns archived.
UPDATE topics
SET archived = 1
WHERE archived = 0
  AND name = 'New Chat'
  AND (initial_message IS NULL OR TRIM(initial_message) = '')
  AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_key = topics.session_key)
  AND NOT EXISTS (SELECT 1 FROM provider_sessions p WHERE p.session_key = topics.session_key)
  AND NOT EXISTS (SELECT 1 FROM claude_code_sessions c WHERE c.session_key = topics.session_key)
  AND NOT EXISTS (SELECT 1 FROM codex_sessions x WHERE x.session_key = topics.session_key)
  AND NOT EXISTS (SELECT 1 FROM muse_sessions u WHERE u.session_key = topics.session_key);
