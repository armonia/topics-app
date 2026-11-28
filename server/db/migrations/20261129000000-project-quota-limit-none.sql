-- "None" as a person's explicit choice (limiti-consumo-progetto): until now a
-- NULL limit meant both "never configured" and "chosen None". The column
-- tells them apart. Additive only: project_quota is live since 20261119000000.
ALTER TABLE project_quota ADD COLUMN limit_none INTEGER NOT NULL DEFAULT 0;
-- Rows written before this column existed with a NULL limit were a person's
-- explicit "None" (the only way to write NULL then), so they keep that meaning.
UPDATE project_quota SET limit_none = 1 WHERE limit_24h_pct IS NULL;
