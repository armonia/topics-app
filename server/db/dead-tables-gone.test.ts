/**
 * The card tables nobody reads are gone. The recurrences they once held moved to
 * `scheduled_jobs` before that (`server/schedule/migration.test.ts`).
 *
 * @covers SCHEMA-05
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { closeDatabase, initDatabase } from "../db";

const DEAD = ["scheduled_card_instances", "scheduled_cards", "task_dependencies", "cron_runs", "scheduled_shadow_runs"];
const REPO_ROOT = join(import.meta.dir, "..", "..");
const dataRoot = mkdtempSync(join(tmpdir(), "dead-tables-"));

afterAll(() => {
  try { closeDatabase(); } catch { /* already closed */ }
  try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* gone */ }
});

const tablesOf = (db: Database) =>
  (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);

describe("the dead card tables", () => {
  test("a database built from today's migrations does not have them", () => {
    const tables = tablesOf(initDatabase(join(REPO_ROOT, "server"), dataRoot));
    expect(tables.filter((t) => DEAD.includes(t))).toEqual([]);
    // the neighbours that are read stay
    expect(tables).toContain("tasks");
    expect(tables).toContain("task_shares");
    expect(tables).toContain("scheduled_jobs");
  });
});
