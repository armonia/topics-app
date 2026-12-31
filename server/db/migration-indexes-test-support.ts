/**
 * The indexes the migration chain builds on given tables, for a test database
 * whose tables are written by hand (`freshDb` in services/tasks-test-db.ts).
 *
 * A timing measured on such a database without them measures plans production
 * never runs: the board-list size test had five of the `tasks` indexes copied
 * by hand and none of `task_comments`, so four comment reads of every list
 * scanned the whole table (~17 ms of its ~70). Read from the migration files
 * themselves, so an index a migration adds or drops reaches the test with it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const CREATE_INDEX = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s+ON\s+(\w+)\s*\([^;]*;/gi;
const DROP_INDEX = /DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(\w+)\s*;/gi;

/** Idempotent DDL, in migration order: every index created on `tables`, minus the ones a later file drops. */
export function migrationIndexStatements(tables: readonly string[], dir = join(import.meta.dir, "..", "..", "runtime", "db", "migrations")): string[] {
  const wanted = new Set(tables.map((t) => t.toLowerCase()));
  const live = new Map<string, string>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, file), "utf8").replace(/--[^\n]*/g, "");
    const events: Array<{ at: number; name: string; ddl: string | null }> = [];
    for (const m of sql.matchAll(CREATE_INDEX)) {
      if (!wanted.has(m[2]!.toLowerCase())) continue;
      const ddl = /IF\s+NOT\s+EXISTS/i.test(m[0]) ? m[0] : m[0].replace(/INDEX\s+/i, "INDEX IF NOT EXISTS ");
      events.push({ at: m.index!, name: m[1]!, ddl });
    }
    for (const m of sql.matchAll(DROP_INDEX)) events.push({ at: m.index!, name: m[1]!, ddl: null });
    for (const e of events.sort((a, b) => a.at - b.at)) {
      if (e.ddl) live.set(e.name, e.ddl); else live.delete(e.name);
    }
  }
  return [...live.values()];
}
