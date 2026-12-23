-- The bridge chat shown in the project view (card 8aec66f2). NULL = none, nothing wired by default.
ALTER TABLE projects ADD COLUMN channel_chat TEXT;
