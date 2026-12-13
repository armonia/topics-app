/**
 * The landing path marks and its alarm, through the real entry points: the CI phase writes `entered` and
 * `ci_green`, the task service writes `landed` once, and the sweep after a land raises a silent CI-phase card.
 *
 * @covers LAND-16
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createCiPhase } from "./tasks-ci-phase";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { UNIT_CI_CHECK } from "../../shared/board-contract";
import { landingPathReport } from "../services/landing-path";
import { freshDb } from "./tasks-test-support";

let db: Database; let svc: TaskService;
beforeEach(() => {
  db = freshDb(); svc = createTaskService(db);
  db.run("CREATE TABLE IF NOT EXISTS activity_log (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, category TEXT NOT NULL, level TEXT, title TEXT NOT NULL, detail TEXT, entity_type TEXT, entity_id TEXT, actor TEXT, session_key TEXT, metadata TEXT)");
});

const marks = (id: string) => (db.query("SELECT title FROM activity_log WHERE category = 'landing-path' AND entity_id = ? ORDER BY timestamp, rowid").all(id) as Array<{ title: string }>).map((r) => r.title);

function cardInPhase() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const phase = createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: () => null,
    whenLanded: () => null,
    tryAutoLand: async () => undefined,
    integrationRepo: async () => "/repo",
    integrationMeasure: async (_p, ids) => { await gate; return { measured: ids, conflicts: [], verdict: "pass" }; },
    integrationCollectMs: 1,
  });
  const task = svc.create({ text: "ship the thing", projectId: "p1" } as never);
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
  const bar = JSON.stringify([{ name: UNIT_CI_CHECK.cmd, cmd: UNIT_CI_CHECK.cmd, ok: true, code: 0, ms: 1, timedOut: false }]);
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = 'pass', checks_commit = 'abc1234def', checks_json = ? WHERE id = ?").run(bar, task.id);
  expect(phase.enterCiPhase(task.projectId, task.id)).toBe(true);
  return { phase, task, release };
}

describe("landing path marks", () => {
  test("entered, ci_green and landed (once) are written by the real paths, and the report reads them", async () => {
    const { task, release } = cardInPhase();
    expect(marks(task.id)).toEqual(["entered"]);
    release();
    await Bun.sleep(100);
    expect(marks(task.id)).toEqual(["entered", "ci_green"]);
    svc.recordLandingState({ taskId: task.id, state: "landed", checkedAt: new Date().toISOString() } as never);
    svc.recordLandingState({ taskId: task.id, state: "landed", checkedAt: new Date().toISOString() } as never);
    expect(marks(task.id)).toEqual(["entered", "ci_green", "landed"]);
    expect(landingPathReport(db, Date.now() + 60_000, 7).cards).toBe(1);
  });

  test("the sweep after a land raises a CI-phase card silent past the limit, with its cause", async () => {
    const { phase, task } = cardInPhase();
    expect(phase.raiseStalledPath(Date.now() + 30 * 60_000)).toBe(0);
    expect(phase.raiseStalledPath(Date.now() + 90 * 60_000)).toBe(1);
    const ask = (db.query("SELECT human_ask FROM tasks WHERE id = ?").get(task.id) as { human_ask: string }).human_ask;
    expect(ask).toContain("Fase CI ferma");
    expect(ask).toContain("coda");
    await phase.sweepAfterLand();
    expect(phase.raiseStalledPath(Date.now() + 90 * 60_000)).toBe(0);
  });
});
