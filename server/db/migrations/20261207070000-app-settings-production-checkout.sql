-- 20261207070000-app-settings-production-checkout.sql
--
-- The folder of the checkout this machine serves in production. After a land,
-- the production release (`services/production-release.ts`) fast-forwards it,
-- rebuilds the client from a clean worktree and restarts the server in a
-- window without turns. NULL/empty = the release does not run.
ALTER TABLE app_settings ADD COLUMN production_checkout TEXT;
