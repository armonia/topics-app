/**
 * `20261223174736-task-work-clock.sql` on the real schema (every migration
 * before it): it only adds. A card and a sub-agent written before it keep every
 * value they had, with no clock running and no first estimate made up.
 *
 * @covers KANBAN-WORK-CLOCK-01
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PROJECT_ROOT } from "./helpers";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";
import { createTaskService } from "../../server/services/tasks";

let root: string | null = null;
const savedDataDir = process.env.DATA_DIR;

afterEach(() => {
  try { closeDatabase(); } catch { /* already closed */ }
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
  if (savedDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = savedDataDir;
});

const ADDED = ["work_since", "work_held_at", "work_hold_reason", "estimate_first_ms", "estimate_revise_at_ms", "estimate_revised_ms"];

test("it adds the clock and the estimate, and invents neither for what was already there", () => {
  root = mkdtempSync(join(tmpdir(), "work-clock-"));
  process.env.DATA_DIR = root;
  const db = initDatabase(PROJECT_ROOT, root);
  const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  for (const name of ADDED) expect(columns("tasks")).toContain(name);
  for (const name of ADDED.slice(3)) expect(columns("subagents")).toContain(name);

  // A row written the way the code of before wrote it: the new columns unnamed.
  db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, agent_ms) VALUES ('old', 'p', 'an old card', 'in_progress', 't', 't', 120000)");
  const task = createTaskService(db).get("old")!.task;
  expect(task.agentMs).toBe(120_000);
  expect([task.workSince, task.workHeld, task.estimate]).toEqual([undefined, undefined, undefined]);
  expect(db.query("SELECT COUNT(*) AS n FROM task_work_marks").get()).toEqual({ n: 0 });

  expect(() => db.run("UPDATE tasks SET work_hold_reason = 'lunch' WHERE id = 'old'")).toThrow(/CHECK/);
  db.run("INSERT INTO task_work_marks (task_id, at, kind, worked_ms, reason) VALUES ('old', 't', 'hold', 1, 'question')");
  db.run("DELETE FROM tasks WHERE id = 'old'");
  expect(db.query("SELECT COUNT(*) AS n FROM task_work_marks").get()).toEqual({ n: 0 });
});
