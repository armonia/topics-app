/**
 * The CI phase queue lives in memory: a card that kept its `ci` stage and its land decision on disk
 * must be put back in the queue at boot, and the queue acts on the outcome GitHub already holds.
 *
 * @covers LAND-16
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

function boot(verdict: "pass" | "fail", landStatus?: () => { phase: string; outcome?: string | null } | null) {
  const landed: string[] = [];
  const bounced: string[] = [];
  const phase = createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: (_p, id) => { landed.push(id); return null; },
    whenLanded: () => null,
    ...(landStatus ? { landStatus } : {}),
    tryAutoLand: async () => undefined,
    integrationRepo: async () => "/repo",
    integrationMeasure: async (_p, ids) => verdict === "pass"
      ? { measured: ids, conflicts: [], verdict: "pass" }
      : { measured: ids, conflicts: [], verdict: "fail", why: "test falliti: foo.test.ts" },
    integrationCollectMs: 1,
  });
  return { phase, landed, bounced };
}

function cardInCiOnDisk() {
  const task = svc.create({ text: "queued before restart", projectId: "p1" } as never);
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = NULL WHERE id = ?").run(task.id);
  svc.setLandIntent({ taskId: task.id, who: "human", inCi: true });
  return task;
}

describe("CI phase queue after a restart", () => {
  test("green outcome: the card is back in the queue and lands", async () => {
    const task = cardInCiOnDisk();
    const { phase, landed } = boot("pass");
    expect(phase.pending(task.projectId)).toEqual([]);
    await phase.sweepAfterLand();
    await Bun.sleep(200);
    expect(landed).toEqual([task.id]);
  });

  test("red outcome: the card goes back to its agent with the failed tests", async () => {
    const task = cardInCiOnDisk();
    const { phase, landed } = boot("fail");
    await phase.sweepAfterLand();
    await Bun.sleep(200);
    expect(landed).toEqual([]);
    const got = svc.get(task.id, { projectId: task.projectId })!;
    expect(got.comments.some((c) => c.content.includes("foo.test.ts"))).toBe(true);
  });

  test("a land waiting on GitHub is not queued again by the sweep", async () => {
    const task = cardInCiOnDisk();
    const { phase, landed } = boot("pass", () => ({ phase: "settled", outcome: "waiting" }));
    await phase.sweepAfterLand();
    await Bun.sleep(200);
    expect(landed).toEqual([]);
    expect(phase.pending(task.projectId)).toEqual([]);
  });

  test("a delivery other than the approved commit is not landed blindly", async () => {
    const task = cardInCiOnDisk();
    db.prepare("UPDATE tasks SET land_intent_commit = 'old0000' WHERE id = ?").run(task.id);
    const { phase, landed } = boot("pass");
    await phase.sweepAfterLand();
    await Bun.sleep(200);
    expect(landed).toEqual([]);
  });
});
