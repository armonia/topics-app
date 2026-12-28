/**
 * The migration that carries the board recurrences into the engine's tables
 * (R1): same ids, same next occurrence, the cards already born kept as runs.
 *
 * @covers SCHED-01
 * @covers AUTO-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { freshDb, PID } from "../services/tasks-test-db";
import { createJobsService } from "./jobs-service";

const dir = join(import.meta.dir, "../db/migrations");

describe("scheduled_cards to scheduled_jobs", () => {
  test("a synthetic DB keeps the same jobs and the same next occurrence", () => {
    const db: Database = freshDb();
    db.run(readFileSync(join(dir, "20261014225051-scheduled-cards.sql"), "utf8"));
    db.run(`INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1', '${PID}', 'old card', 'backlog', 'x', 'x')`);
    db.run(`INSERT INTO scheduled_cards (id, project_id, text, status, labels_json, cron, time_zone, enabled, next_run_at, created_at, updated_at, deleted_at)
      VALUES ('a', '${PID}', 'Check the deploy', 'todo', '["feature"]', '0 9 * * 1', 'Europe/Rome', 1, '2026-10-26T08:00:00.000Z', 'c', 'u', NULL),
             ('b', '${PID}', 'Paused one', 'backlog', '[]', '*/5 * * * *', 'UTC', 0, '2026-10-20T00:00:00.000Z', 'c', 'u', 'gone')`);
    db.run(`INSERT INTO scheduled_card_instances (id, scheduled_card_id, task_id, occurrence_key, created_at) VALUES ('i1', 'a', 't1', '2026-10-19T09:00', '2026-10-19T07:00:00.000Z')`);

    db.run(readFileSync(join(dir, "20261121105631-scheduled-jobs.sql"), "utf8"));

    const jobs = db.query("SELECT id, project_id, enabled, next_run_at, deleted_at, schedule_json, action_json FROM scheduled_jobs ORDER BY id").all() as Array<Record<string, unknown>>;
    expect(jobs.map(j => [j.id, j.enabled, j.next_run_at, j.deleted_at])).toEqual([
      ["a", 1, "2026-10-26T08:00:00.000Z", null],
      ["b", 0, "2026-10-20T00:00:00.000Z", "gone"],
    ]);
    expect(JSON.parse(jobs[0].schedule_json as string)).toEqual({ kind: "cron", expr: "0 9 * * 1", tz: "Europe/Rome" });
    expect(JSON.parse(jobs[0].action_json as string)).toEqual({ kind: "card", text: "Check the deploy", status: "todo", labels: ["feature"] });
    expect(db.query("SELECT job_id, task_id, status FROM scheduled_job_runs").all()).toEqual([{ job_id: "a", task_id: "t1", status: "ok" }]);
    // running it twice changes nothing
    db.run(readFileSync(join(dir, "20261121105631-scheduled-jobs.sql"), "utf8"));
    expect((db.query("SELECT COUNT(*) AS n FROM scheduled_jobs").get() as { n: number }).n).toBe(2);
  });
});

describe("AUTO-01: the board recurrences are automations, on if they were on and off if they were off", () => {
  test("counted before and after, with the same hour and text", () => {
    const db: Database = freshDb();
    db.run(readFileSync(join(dir, "20261014225051-scheduled-cards.sql"), "utf8"));
    const rows: Array<[string, string, string, number]> = [["a", "Check the deploy", "0 9 * * 1", 1], ["b", "Water the plants", "0 8 * * *", 1], ["c", "Old report", "0 7 1 * *", 0], ["d", "Quarterly review", "0 10 1 */3 *", 0]];
    for (const [id, text, cron, enabled] of rows) {
      db.run(`INSERT INTO scheduled_cards (id, project_id, text, status, labels_json, cron, time_zone, enabled, next_run_at, created_at, updated_at)
        VALUES ('${id}', '${PID}', '${text}', 'todo', '[]', '${cron}', 'Europe/Rome', ${enabled}, '2027-01-04T08:00:00.000Z', 'c', 'u')`);
    }
    const before = db.query("SELECT COUNT(*) AS total, SUM(enabled) AS enabled FROM scheduled_cards WHERE deleted_at IS NULL").get();

    // Every migration of the scheduled jobs, in order, the workflow one last.
    for (const file of ["20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql", "20261224000304-scheduled-job-unsigned-start.sql", "20261224163314-scheduled-job-switched-off-by.sql", "20261228130000-automation-workflows.sql"]) {
      db.run(readFileSync(join(dir, file), "utf8").replace(/ALTER TABLE app_settings[^;]*;/g, ""));
    }

    const after = db.query("SELECT COUNT(*) AS total, SUM(enabled) AS enabled FROM scheduled_jobs WHERE deleted_at IS NULL").get();
    expect(before).toEqual({ total: 4, enabled: 2 });
    expect(after).toEqual(before as object);
    // What the panel reads, one by one.
    const listed = createJobsService(db, { engine: { runNow: () => null, cancelOpenRuns: () => 0 }, projectPath: () => "board-dir" }).list();
    expect(listed.map((job) => [job.id, job.enabled, (job.schedule as { expr: string }).expr, (job.action as { text: string }).text]))
      .toEqual(rows.map(([id, text, cron, enabled]) => [id, enabled === 1, cron, text]));
  });
});
