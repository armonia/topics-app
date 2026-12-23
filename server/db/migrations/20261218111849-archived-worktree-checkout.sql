-- 20261218111849-archived-worktree-checkout.sql
--
-- Il prefisso è un timestamp UTC (YYYYMMDDHHMMSS), non un contatore: è quello
-- che rende impossibile la collisione fra card in parallelo. Non rinominarlo.
--
-- Scrivi qui SOTTO cosa cambia e perché. Poi:
--   bun run scripts/gen-migrations-manifest.ts   (se hai toccato il nome)
--   bun run check:migrations

-- Keep the topic's binding and exact Git reference while its checkout is absent.
ALTER TABLE worktrees ADD COLUMN archived_checkout_ref TEXT;
