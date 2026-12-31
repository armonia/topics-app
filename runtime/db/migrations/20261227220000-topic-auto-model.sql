-- topic-auto-model
--
-- A chat on «Automatic» that outgrew the everyday model moves to the most
-- capable one at the start of a turn, once: every change of model throws the
-- prompt cache away. This column holds the model it moved to (NULL = it never
-- did), so the choice survives a restart and the selector can name it.
ALTER TABLE topics ADD COLUMN auto_model TEXT;
-- The prompt size of the last call of the Topics engine, one of the three
-- things that move a chat up. `session_context` is not written for that engine,
-- and it drives other things (the card agents' context ceiling).
ALTER TABLE topics ADD COLUMN last_prompt_tokens INTEGER;
-- `system_prompt` stays last (see 20261222132234-topic-prompt-last-column).
ALTER TABLE topics ADD COLUMN system_prompt_moved TEXT;
UPDATE topics SET system_prompt_moved = system_prompt;
ALTER TABLE topics DROP COLUMN system_prompt;
ALTER TABLE topics RENAME COLUMN system_prompt_moved TO system_prompt;
