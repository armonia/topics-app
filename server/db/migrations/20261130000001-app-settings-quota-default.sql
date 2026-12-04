-- The limit proposed when a person sets one for a project (card 7195a878), and the
-- unit it is written in. NULL = the built-in proposal: 10 percent of the day's quota.
-- A project without a row of its own has no limit; this is only the suggested value.
ALTER TABLE app_settings ADD COLUMN quota_default_limit REAL;
ALTER TABLE app_settings ADD COLUMN quota_default_unit TEXT;
