-- 20261218014221-free-router-usage.sql
--
-- Tokens spent on the free channels, per channel and per UTC day (the day the
-- providers reset their free quotas on). Written by the in-server free router
-- (server/providers/free-router/) after every answer it forwards; read by
-- GET /api/providers/endpoints/free-router/usage for the picker and the hub.
--
-- `estimated_tokens` counts answers that carried no `usage` block, sized from
-- their characters (4 per token), so the report can say how much is a guess.
-- `neurons` is the Cloudflare Workers AI estimate the router checks before a
-- request, so a paid account never goes past its free daily allowance.
CREATE TABLE IF NOT EXISTS free_router_usage (
  day TEXT NOT NULL,
  channel TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  neurons REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, channel)
);
