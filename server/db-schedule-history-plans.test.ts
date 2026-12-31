/**
 * The reads the schedule makes on every tick stay on an index, whatever the
 * history: the open-run check and the reads by closing time.
 *
 * @covers DBSLOW-10
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../scripts/lib/db/db";
import { createScheduleEngine } from "./schedule/engine";
import { createRunDelivery } from "./schedule/deliver/run-delivery";

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "schedule-history-plans-"));
  initDatabase(resolve(import.meta.dir, ".."), root);
});
afterAll(() => { try { closeDatabase(); } catch { /* not opened */ } rmSync(root, { recursive: true, force: true }); });

/** The database, noting every statement that goes through it. */
function tapping(db: Database, seen: string[]): Database {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop !== "query" && prop !== "prepare") return value.bind(target);
      return (sql: string) => { seen.push(sql); return value.call(target, sql); };
    },
  });
}

/** The plan lines that touch the run history. */
function runsPlan(sql: string): string[] {
  const params = Array.from({ length: sql.split("?").length - 1 }, () => "x");
  const rows = getDatabase().query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((r) => r.detail).filter((d) => /scheduled_job_runs|^(SEARCH|SCAN) r\b/.test(d));
}

describe("the schedule over a long history", () => {
  test("open runs and recent runs are read from their indexes", async () => {
    const db = getDatabase();
    const now = new Date("2026-12-25T12:00:00.000Z");
    db.query(`INSERT INTO scheduled_jobs (id, name, action_json, schedule_json, enabled, next_run_at, created_at, updated_at)
      VALUES ('j1', 'Job', '{"kind":"command"}', '{"kind":"every","minutes":10}', 1, ?, ?, ?)`).run(now.toISOString(), now.toISOString(), now.toISOString());
    db.query(`INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, finished_at)
      VALUES ('r1', 'j1', 'k1', ?, 'error', ?, ?)`).run(now.toISOString(), now.toISOString(), now.toISOString());

    const seen: string[] = [];
    const spied = tapping(db, seen);
    createScheduleEngine(spied, { now: () => now, executors: {} }).tick();
    await createRunDelivery({ db: spied, now: () => now, settings: () => ({}), alert: () => {}, sender: (async () => {}) } as never).sweep();

    const reads = seen.filter((sql) => /FROM scheduled_job_runs|JOIN scheduled_job_runs/.test(sql));
    const openCheck = reads.filter((sql) => sql.startsWith("SELECT 1 FROM scheduled_job_runs") && sql.includes("job_id = ?") && sql.includes("'pending'"));
    const byTime = reads.filter((sql) => /finished_at (<|>)|ORDER BY finished_at/.test(sql));
    expect(openCheck.length).toBeGreaterThan(0);
    expect(byTime.length).toBeGreaterThanOrEqual(2);
    for (const sql of openCheck) expect(runsPlan(sql).join(" | ")).toContain("scheduled_job_runs_open");
    for (const sql of byTime) expect(runsPlan(sql).join(" | ")).toMatch(/finished_at[<>]|scheduled_job_runs_job_finished|scheduled_job_runs_finished/);
  });
});
