-- 20261129180000-scheduled-review-judgments.sql
--
-- One row per model judgment the scheduled review spent, so the daily cap
-- survives the server reloads that follow every save under server/.
CREATE TABLE IF NOT EXISTS scheduled_review_judgments (at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_scheduled_review_judgments_at ON scheduled_review_judgments (at);
