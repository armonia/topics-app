/**
 * The zone `next_run_at` was calculated in: one nullable column on a table
 * that already holds jobs. Rows written before it must read NULL (= "not
 * known", which the engine answers by adopting the current zone without moving
 * the occurrence), and running the file against a database that has the other
 * schedule migrations must leave every existing value as it was.
 *
 * @covers SCHED-01
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { freshDb, PID } from "../../server/services/tasks-test-db";

const dir = join(import.meta.dir, "../../runtime/db/migrations");
const read = (file: string) => readFileSync(join(dir, file), "utf8");

test("existing jobs keep their next_run_at and read NULL for the new column", () => {
  const db = freshDb();
  for (const file of ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql"]) db.run(read(file));
  db.run(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, enabled, next_run_at, created_at, updated_at)
    VALUES ('a', 'a', '${PID}', '{"kind":"cron","expr":"0 9 * * *","tz":"local"}', '{"kind":"card","text":"x","status":"backlog","labels":[]}', 1, '2026-11-29T08:00:00.000Z', 'c', 'u')`);

  db.run(read("20261128222054-scheduled-jobs-next-run-zone.sql"));

  expect(db.query("SELECT next_run_at, next_run_zone FROM scheduled_jobs WHERE id = 'a'").get()).toEqual({
    next_run_at: "2026-11-29T08:00:00.000Z",
    next_run_zone: null,
  });
  db.run("UPDATE scheduled_jobs SET next_run_zone = 'Asia/Kolkata' WHERE id = 'a'");
  expect(db.query("SELECT next_run_zone FROM scheduled_jobs WHERE id = 'a'").get()).toEqual({ next_run_zone: "Asia/Kolkata" });
});
