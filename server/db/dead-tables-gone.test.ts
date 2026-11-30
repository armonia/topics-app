/**
 * The card tables nobody reads are gone, and the recurrences they once held are
 * not lost with them.
 *
 * @covers SCHEMA-05
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { closeDatabase, initDatabase } from "../db";
import { freshDb, PID } from "../services/tasks-test-db";

const DEAD = ["scheduled_card_instances", "scheduled_cards", "task_dependencies"];
const REPO_ROOT = join(import.meta.dir, "..", "..");
const MIGRATIONS = join(import.meta.dir, "migrations");
const dataRoot = mkdtempSync(join(tmpdir(), "dead-tables-"));

afterAll(() => {
  try { closeDatabase(); } catch { /* already closed */ }
  try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* gone */ }
});

const tablesOf = (db: Database) =>
  (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
const sql = (file: string) => readFileSync(join(MIGRATIONS, file), "utf8");

describe("the dead card tables", () => {
  test("a database built from today's migrations does not have them", () => {
    const tables = tablesOf(initDatabase(join(REPO_ROOT, "server"), dataRoot));
    expect(tables.filter((t) => DEAD.includes(t))).toEqual([]);
    // the neighbours that are read stay
    expect(tables).toContain("tasks");
    expect(tables).toContain("task_shares");
    expect(tables).toContain("scheduled_jobs");
  });

  test("a database that still holds rows in them keeps its jobs, its runs and its cards", () => {
    const db: Database = freshDb();
    db.run("PRAGMA foreign_keys = ON");
    db.run("CREATE TABLE IF NOT EXISTS task_dependencies (blocker_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, blocked_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, PRIMARY KEY (blocker_id, blocked_id))");
    db.run(sql("20261014225051-scheduled-cards.sql"));
    db.run(`INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1', '${PID}', 'one', 'backlog', 'x', 'x'), ('t2', '${PID}', 'two', 'backlog', 'x', 'x')`);
    db.run("INSERT INTO task_dependencies (blocker_id, blocked_id) VALUES ('t1', 't2')");
    db.run(`INSERT INTO scheduled_cards (id, project_id, text, status, cron, next_run_at, created_at, updated_at) VALUES ('a', '${PID}', 'Check the deploy', 'todo', '0 9 * * 1', '2026-10-26T08:00:00.000Z', 'c', 'u')`);
    db.run("INSERT INTO scheduled_card_instances (id, scheduled_card_id, task_id, occurrence_key, created_at) VALUES ('i1', 'a', 't1', '2026-10-19T09:00', 'c')");
    db.run(sql("20261121105631-scheduled-jobs.sql"));

    const drop = sql("20261130233828-drop-dead-card-tables.sql");
    db.run(drop);
    db.run(drop); // a second pass finds nothing to do

    expect(tablesOf(db).filter((t) => DEAD.includes(t))).toEqual([]);
    expect(db.query("SELECT id FROM scheduled_jobs").all()).toEqual([{ id: "a" }]);
    expect(db.query("SELECT job_id, task_id FROM scheduled_job_runs").all()).toEqual([{ job_id: "a", task_id: "t1" }]);
    expect(db.query("SELECT id FROM tasks ORDER BY id").all()).toEqual([{ id: "t1" }, { id: "t2" }]);
  });
});
