/**
 * After the handover (R34) the copy of the external runs and the shadow mode are
 * gone from the schema. A job still on trial is turned off, never started.
 *
 * @covers SCHED-10
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { freshDb, PID } from "../services/tasks-test-db";

const dir = join(import.meta.dir, "../db/migrations");
const run = (db: Database, file: string) => db.run(readFileSync(join(dir, file), "utf8"));

describe("the external scheduler's leftovers", () => {
  test("cron_runs, the shadow runs and the shadow column go; a job on trial is turned off", () => {
    const db: Database = freshDb();
    for (const file of ["20261014225051-scheduled-cards.sql", "20261118130000-cron-runs.sql", "20261121105631-scheduled-jobs.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql", "20261202010151-scheduled-job-handovers.sql"]) run(db, file);
    const insert = db.prepare(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, enabled, next_run_at, next_run_zone, created_by, created_at, updated_at, shadow)
      VALUES (?, ?, '${PID}', '{"kind":"cron","expr":"0 9 * * *"}', '{"kind":"command","argv":["true"]}', 1, '2026-12-12T08:00:00.000Z', 'Europe/Rome', 'user', 'c', 'u', ?)`);
    insert.run("live", "Taken over", 0);
    insert.run("trial", "Still on trial", 1);
    db.run("INSERT INTO scheduled_job_handovers (job_id, at, actor, reason) VALUES ('live', 'a', 'cutover', 'tranche 4')");

    run(db, "20261211150000-scheduled-jobs-external-gone.sql");

    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    expect(tables).not.toContain("cron_runs");
    expect(tables).not.toContain("scheduled_shadow_runs");
    expect(tables).toContain("scheduled_job_handovers");
    const columns = (db.query("PRAGMA table_info(scheduled_jobs)").all() as { name: string }[]).map((c) => c.name);
    expect(columns).not.toContain("shadow");
    expect(db.query("SELECT id, enabled, next_run_at FROM scheduled_jobs ORDER BY id").all()).toEqual([
      { id: "live", enabled: 1, next_run_at: "2026-12-12T08:00:00.000Z" },
      { id: "trial", enabled: 0, next_run_at: null },
    ]);
    expect((db.query("SELECT COUNT(*) AS n FROM scheduled_job_handovers").get() as { n: number }).n).toBe(1);
  });
});
