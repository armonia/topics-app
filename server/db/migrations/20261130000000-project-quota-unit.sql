-- The unit a project's limit is written in (card 7195a878): "pct" = a share of the
-- day's quota (the default), "points" = quota points over 24h (what the column held
-- before this), "currency" = cents of spend over 24h for accounts billed by use.
-- NULL = follow the default unit chosen in Settings.
ALTER TABLE project_quota ADD COLUMN limit_unit TEXT;
-- A limit written before this column existed was in points: it keeps that meaning.
UPDATE project_quota SET limit_unit = 'points' WHERE limit_24h_pct IS NOT NULL;
