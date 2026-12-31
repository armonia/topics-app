/**
 * `20261224152825-estimate-of-half-counted-runs.sql` run on the real schema over
 * cards written the way the clock wrote them: only the estimates held against a
 * part of a run go, and nothing else of the card moves.
 *
 * @covers KANBAN-WORK-CLOCK-01
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PROJECT_ROOT } from "./helpers";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";

let root: string | null = null;
const savedDataDir = process.env.DATA_DIR;

afterEach(() => {
  try { closeDatabase(); } catch { /* already closed */ }
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
  if (savedDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = savedDataDir;
});

test("only the cards counted from the middle of their run lose the estimate", () => {
  root = mkdtempSync(join(tmpdir(), "half-counted-"));
  process.env.DATA_DIR = root;
  const db = initDatabase(PROJECT_ROOT, root);
  const clockAt = Date.parse("2026-12-24T12:35:35.000Z");
  const iso = (minutes: number) => new Date(clockAt + minutes * 60_000).toISOString();
  db.run("UPDATE schema_migrations SET applied_at = ? WHERE name LIKE '20261223174736-%'", [iso(0)]);
  // Minutes from the first run of the clock: when the card left, when its estimate was written.
  const cards: Array<[id: string, machine: string | null, left: number, seen: number]> = [
    ["at-work-before-the-clock", null, -580, 0.7],
    ["restarted-since", null, 95, 0.7],
    ["left-here", null, 72, 72.3],
    ["set-up-for-long-here", null, 80, 84],
    ["left-elsewhere", "m1", 57, 57.2],
    ["begun-unseen-elsewhere", "m1", 68.6, 71.2],
  ];
  // The machines are only names here: no row of theirs is read.
  db.run("PRAGMA foreign_keys = OFF");
  for (const [id, machine, left, seen] of cards) {
    db.run(`INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, agent_ms, machine_id, in_progress_at, estimate_first_ms, estimate_revise_at_ms, estimate_revised_ms)
            VALUES (?, 'p', ?, 'review', 't', 't', 120000, ?, ?, 100, 75, 150)`, [id, id, machine, iso(left)]);
    db.run("INSERT INTO task_work_marks (task_id, at, kind, worked_ms, estimate_ms, reason) VALUES (?, ?, 'estimate', 0, 100, 'closed-cards:50')", [id, iso(seen)]);
  }
  const file = readFileSync(join(PROJECT_ROOT, "runtime/db/migrations/20261224152825-estimate-of-half-counted-runs.sql"), "utf8");
  db.exec(file);
  db.exec(file); // twice is the same as once

  const kept = db.query("SELECT id FROM tasks WHERE estimate_first_ms = 100 AND estimate_revise_at_ms = 75 AND estimate_revised_ms = 150 ORDER BY id").all() as Array<{ id: string }>;
  expect(kept.map((r) => r.id)).toEqual(["left-elsewhere", "left-here", "set-up-for-long-here"]);
  expect(db.query("SELECT COUNT(*) AS n FROM tasks WHERE estimate_first_ms IS NULL AND estimate_revise_at_ms IS NULL AND estimate_revised_ms IS NULL AND agent_ms = 120000 AND updated_at = 't'").get()).toEqual({ n: 3 });
  expect(db.query("SELECT COUNT(*) AS n FROM task_work_marks").get()).toEqual({ n: 6 });
});
