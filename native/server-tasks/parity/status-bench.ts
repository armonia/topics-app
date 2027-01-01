/**
 * The bench of the status changes: the reading bench, with the rows `status.ts`
 * meets beyond it.
 */
import type { Database } from "bun:sqlite";
import { bench, card, insert } from "./query-bench";

export { card, comment, insert, NOW, PID } from "./query-bench";

/** Columns and tables the status changes meet beyond the reading bench. */
function extend(db: Database) {
  const have = new Set((db.query("PRAGMA table_info(board_settings)").all() as Array<{ name: string }>).map((c) => c.name));
  for (const column of [
    "max_agents_mode TEXT", "machine_budget_share REAL", "agent_cost_cap_cents INTEGER",
    "agent_cost_cap_cents_24h INTEGER", "checks_mem_floor_gb INTEGER",
  ]) if (!have.has(column.split(" ")[0]!)) db.run(`ALTER TABLE board_settings ADD COLUMN ${column}`);
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'app_settings'").get()) {
    db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY, auto_dispatch INTEGER)");
    db.run("INSERT INTO app_settings (id, auto_dispatch) VALUES (1, 0)");
  }
  db.run("CREATE TABLE IF NOT EXISTS agent_spend (at TEXT, cents INTEGER, unpriced_cost_tokens INTEGER)");
}

export function statusBench(cases: Parameters<typeof bench>[0], seed: (db: Database) => void) {
  return bench(cases, (db) => {
    extend(db);
    seed(db);
  });
}

export { card as seedCard, insert as seedRow };
