/**
 * The `resources` cause opens an investigation only while a disk or RAM floor still holds, measured now.
 *
 * @covers CHECK-03
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../db/migrations-embedded";
import { createTaskService } from "./tasks";
import { createCures } from "./topics-check-cures";
import { DEFAULT_THRESHOLDS, type Sample } from "./topics-check";

const NOW = Date.parse("2026-11-22T12:00:00.000Z");

function run(floorActive: boolean | undefined) {
  const db = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
  db.run("PRAGMA foreign_keys = OFF");
  const svc = createTaskService(db, { now: () => new Date(NOW).toISOString() });
  db.query("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('a', 'work', 'c', 'todo', 'x', 'x')").run();
  const cures = createCures({
    db, svc, now: () => NOW, emit: () => {}, reassign: () => false,
    ...(floorActive === undefined ? {} : { resourceFloorActive: () => floorActive }),
  });
  const sample: Sample = { at: NOW, todo: 1, machines: [], stuck: [{ id: "a", status: "todo", hours: 3, cause: "resources" }], moves: [] };
  const out = cures.run(sample, DEFAULT_THRESHOLDS, { boardId: "inv", perDay: 3 });
  const opened = (db.query("SELECT id FROM tasks WHERE claude_task_id LIKE 'topics-check:%'").all() as unknown[]).length;
  return { out, opened };
}

describe("the resources cause", () => {
  test("a card that once waited on a floor but today waits for a package opens no investigation", () => {
    expect(run(false)).toEqual({ out: [], opened: 0 });
  });
  test("a floor that still holds, measured now, is investigated", () => {
    expect(run(true)).toEqual({ out: [{ key: "resources:local", outcome: "investigated" }], opened: 1 });
  });
});
