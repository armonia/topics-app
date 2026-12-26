-- WHO NAMED A CHAT. A name the person wrote is never touched; one the machine
-- wrote (the first words of the first message, then the AI's) gives way to a
-- better one. Until now nobody could tell them apart: the first words looked
-- like a choice, and kept the AI from naming the chat.
--
-- A chat that already exists is the person's, in doubt always: guessing wrong
-- would rename something they chose. Automatic are only the placeholder nobody
-- ever wrote and, in the step that runs with this file (`migration-steps.ts`),
-- the names that are certainly the first words of the first message. No name
-- changes here: the AI gives a new one when the chat gets its next answer.
ALTER TABLE topics ADD COLUMN name_source TEXT NOT NULL DEFAULT 'user' CHECK (name_source IN ('auto', 'user'));
-- How many times the AI settled the name: once after the first answer, once
-- more when the talk has gone on, and never again.
ALTER TABLE topics ADD COLUMN name_rounds INTEGER NOT NULL DEFAULT 0;
UPDATE topics SET name_source = 'auto' WHERE name = 'New Chat';
