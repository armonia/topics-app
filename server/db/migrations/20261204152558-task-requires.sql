-- 20261204152558-task-requires.sql
--
-- The timestamp prefix is what keeps parallel cards from colliding: do not rename it.
--
-- MACHINE-20: what a card needs from the machine that runs it, as a JSON
-- array of tokens (os:macos, tool:git, secret:NAME). NULL = undeclared, and
-- the dispatcher falls back to reading paths in the card text. An empty array
-- is a declaration too: the card needs nothing in particular. Nullable with no
-- default, so no row is rewritten.
ALTER TABLE tasks ADD COLUMN requires TEXT;
