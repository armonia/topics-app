-- "Delete forever" for a chat (server/services/delete-chat.ts).
--
-- engine_session_log: every engine session a chat ever had. The per-engine
-- tables keep the CURRENT id only and forget it on /clear, so the transcript of
-- an earlier session could not be found again. Filled by triggers, so no
-- provider has to remember to write it. Ids overwritten before this migration
-- are not recorded anywhere and cannot be recovered.
CREATE TABLE IF NOT EXISTS engine_session_log (
  session_key TEXT NOT NULL,
  engine      TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  PRIMARY KEY (session_key, engine, session_id)
);

INSERT OR IGNORE INTO engine_session_log
  SELECT session_key, 'claude-code', claude_session_id FROM claude_code_sessions WHERE claude_session_id IS NOT NULL;
INSERT OR IGNORE INTO engine_session_log
  SELECT session_key, 'codex', codex_thread_id FROM codex_sessions WHERE codex_thread_id IS NOT NULL;
INSERT OR IGNORE INTO engine_session_log
  SELECT session_key, 'muse', muse_session_id FROM muse_sessions WHERE muse_session_id IS NOT NULL;
INSERT OR IGNORE INTO engine_session_log
  SELECT session_key, provider, provider_session_id FROM provider_sessions WHERE provider_session_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS trg_esl_claude_i AFTER INSERT ON claude_code_sessions WHEN NEW.claude_session_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, 'claude-code', NEW.claude_session_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_esl_claude_u AFTER UPDATE OF claude_session_id ON claude_code_sessions WHEN NEW.claude_session_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, 'claude-code', NEW.claude_session_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_esl_codex_i AFTER INSERT ON codex_sessions WHEN NEW.codex_thread_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, 'codex', NEW.codex_thread_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_esl_codex_u AFTER UPDATE OF codex_thread_id ON codex_sessions WHEN NEW.codex_thread_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, 'codex', NEW.codex_thread_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_esl_muse_i AFTER INSERT ON muse_sessions WHEN NEW.muse_session_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, 'muse', NEW.muse_session_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_esl_muse_u AFTER UPDATE OF muse_session_id ON muse_sessions WHEN NEW.muse_session_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, 'muse', NEW.muse_session_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_esl_provider_i AFTER INSERT ON provider_sessions WHEN NEW.provider_session_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, NEW.provider, NEW.provider_session_id);
END;
CREATE TRIGGER IF NOT EXISTS trg_esl_provider_u AFTER UPDATE OF provider_session_id ON provider_sessions WHEN NEW.provider_session_id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO engine_session_log VALUES (NEW.session_key, NEW.provider, NEW.provider_session_id);
END;

-- A deleted chat stays deleted: a late write from a turn or a queued resend
-- would otherwise bring back rows nothing can reach or remove any more.
CREATE TABLE IF NOT EXISTS deleted_chats (
  session_key TEXT PRIMARY KEY,
  deleted_at  TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_messages_of_deleted_chat BEFORE INSERT ON messages
WHEN EXISTS (SELECT 1 FROM deleted_chats WHERE session_key = NEW.session_key)
BEGIN
  SELECT RAISE(IGNORE);
END;
