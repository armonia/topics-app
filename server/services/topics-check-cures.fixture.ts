/**
 * The shared bench of the cures tests: one migrated schema, a task service on a clock the tests move,
 * and the samples the cures read.
 */
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { createTaskService } from "./tasks";
import { createCures } from "./topics-check-cures";
import { DEFAULT_THRESHOLDS, type Sample, type StuckCard } from "./topics-check";

const START = Date.parse("2026-11-22T12:00:00.000Z");
/** The tests' clock: `setup` rewinds it, a test moves it with `clock.at += …`. */
export const clock = { at: START };
export const DAY = 24 * 3_600_000;
export const T = DEFAULT_THRESHOLDS;
const SCHEMA = (() => {
  const d = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) d.run(m.sql);
  return d.serialize();
})();

export function setup(opts: { reassign?: boolean } = {}) {
  clock.at = START;
  const db = Database.deserialize(SCHEMA);
  db.run("PRAGMA foreign_keys = OFF");
  // The same clock as the cures: a card made "today" is today whatever day the suite runs.
  const svc = createTaskService(db, { now: () => new Date(clock.at).toISOString() });
  /** `placed`: the system put the card on its machine (a person's pin has no `overflowed_at`). */
  const card = (id: string, machineId: string | null = null, status = "todo", runOpen = 0, placed = true) => {
    db.query("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, machine_id, node_run_open, overflowed_at) VALUES (?, 'work', 'c', ?, 'x', 'x', ?, ?, ?)").run(id, status, machineId, runOpen, machineId && placed ? "x" : null);
  };
  const emitted: string[] = [];
  const reassigned: string[] = [];
  const failureCalls: string[] = [];
  const open = new Set<string>();
  const cures = createCures({
    db, svc, now: () => clock.at, emit: (task) => emitted.push(task.id),
    reassign: (task) => { reassigned.push(task.id); return opts.reassign ?? true; },
    breaker: { failure: (id) => { failureCalls.push(id); open.add(id); }, isOpen: (id) => open.has(id) },
  });
  const lines = (id: string) => (svc.get(id)?.comments ?? []).map((c) => c.content);
  const opened = () => (db.query("SELECT id, text FROM tasks WHERE claude_task_id LIKE 'topics-check:%'").all() as { id: string; text: string }[]);
  return { db, svc, card, cures, reassigned, failureCalls, lines, opened, emitted };
}
export const stuck = (id: string, cause: StuckCard["cause"]): StuckCard => ({ id, status: "todo", hours: 3, cause });
export const sample = (stuckCards: StuckCard[] = [], moves: Sample["moves"] = []): Sample => ({ at: clock.at, todo: 1, machines: [], stuck: stuckCards, moves });
export const ON_BOARD = { boardId: "inv", perDay: 3 };
export const OFF = { boardId: null, perDay: 3 };
export const bounces = (id: string, from = clock.at) => Array.from({ length: 4 }, (_, i) => ({ id, at: from - i * 60_000, to: "n1", silent: false }));
