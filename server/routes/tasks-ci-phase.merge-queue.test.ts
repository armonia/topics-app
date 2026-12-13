/**
 * With GitHub's merge queue certainly on, a land asked from the CI phase skips the integration measure and goes
 * straight to the land (pull request + queue): the merge group rebuilds the whole suite, so measuring first paid
 * the same CI twice. Off or unknown keeps the measure.
 *
 * @covers LAND-16
 * @covers LAND-23
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createCiPhase } from "./tasks-ci-phase";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { UNIT_CI_CHECK } from "../../shared/board-contract";
import { freshDb } from "./tasks-test-support";

let db: Database; let svc: TaskService;
beforeEach(() => { db = freshDb(); svc = createTaskService(db); });

async function run(mode: "on" | "off" | "unknown") {
  const landed: string[] = [];
  const measured: string[][] = [];
  const phase = createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: (_p, id) => { landed.push(id); return null; },
    whenLanded: () => null,
    tryAutoLand: async () => undefined,
    integrationRepo: async () => "/repo",
    integrationMeasure: async (_p, ids) => { measured.push(ids); return { measured: ids, conflicts: [], verdict: "pass" }; },
    integrationCollectMs: 1,
    mergeQueueMode: async () => mode,
  });
  const task = svc.create({ text: "queue case", projectId: "p1" } as never);
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
  const bar = JSON.stringify([{ name: UNIT_CI_CHECK.cmd, cmd: UNIT_CI_CHECK.cmd, ok: true, code: 0, ms: 1, timedOut: false }]);
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = 'pass', checks_commit = 'abc1234def', checks_json = ? WHERE id = ?").run(bar, task.id);
  expect(phase.enterCiPhase(task.projectId, task.id)).toBe(true);
  await Bun.sleep(150);
  return { task, landed, measured };
}

describe("CI phase and the merge queue", () => {
  test("queue on: no integration measure, the card lands through the PR", async () => {
    const { task, landed, measured } = await run("on");
    expect(measured).toEqual([]);
    expect(landed).toEqual([task.id]);
  });

  test("queue off: measured as before, then lands", async () => {
    const { task, landed, measured } = await run("off");
    expect(measured).toEqual([[task.id]]);
    expect(landed).toEqual([task.id]);
  });

  test("queue unknown: measured as before", async () => {
    const { task, landed, measured } = await run("unknown");
    expect(measured).toEqual([[task.id]]);
    expect(landed).toEqual([task.id]);
  });
});
