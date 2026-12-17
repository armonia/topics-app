-- agent_deletable_folders: path prefixes (one per line or comma separated) a
-- native agent may `rm -r` in auto-apply, also in an `ssh <host> rm -r …`
-- command. NULL = none: only the always-allowed cases pass.
ALTER TABLE app_settings ADD COLUMN agent_deletable_folders TEXT;
