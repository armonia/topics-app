-- The limit a project nobody configured gets (card 7195a878), and the unit it is
-- written in. NULL = the built-in default: 10 percent of the day's quota.
ALTER TABLE app_settings ADD COLUMN quota_default_limit REAL;
ALTER TABLE app_settings ADD COLUMN quota_default_unit TEXT;
