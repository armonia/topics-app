-- 20261206020000-machine-spend-limit-unit.sql
--
-- The machine 24h spend brake gets a UNIT, like a project limit has. Today the
-- only unit it can carry is currency: the number in `agent_cost_cap_cents_24h`
-- is already cents, so it is kept as it is (no value is rewritten, nothing is
-- lost) and the new column just names what it is measured in.
ALTER TABLE board_settings ADD COLUMN agent_cost_cap_unit_24h TEXT NOT NULL DEFAULT 'currency';
