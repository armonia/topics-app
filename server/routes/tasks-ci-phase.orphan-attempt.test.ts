/**
 * Card 431c1fe7: a `running` attempt whose session has no live turn must not keep an approved card out
 * of the CI phase. Uses the REAL cardTurnIsLive of tasks-land (no stub).
 * @covers LAND-16
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createCiPhase } from "./tasks-ci-phase";
import { createTasksLand } from "./tasks-land";
import { createTaskAttemptStore } from "../services/task-attempts";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { UNIT_CI_CHECK } from "../../shared/board-contract";
import { freshDb } from "./tasks-test-support";

let db: Database; let svc: TaskService;
beforeEach(() => { db = freshDb(); svc = createTaskService(db); });

describe("approved card with an orphan running attempt", () => {
  test("the CI phase keeps it (stillWanted true, takeBatch keeps)", async () => {
    const attempts = createTaskAttemptStore(db);
    const land = createTasksLand(
      { opts: { hasLiveTurn: () => false }, svc, attempts, db, broadcastToAll: () => undefined, dispatcher: undefined } as never,
      {} as never,
    );
    const measured: string[][] = [];
    const phase = createCiPhase({
      svc, db, broadcast: () => undefined,
      cardTurnIsLive: (t) => land.cardTurnIsLive(t),
      landDirect: () => null, whenLanded: () => null, tryAutoLand: async () => undefined,
      integrationRepo: async () => "/repo",
      integrationMeasure: async (_p, ids) => { measured.push(ids); return { measured: ids, conflicts: [], verdict: "pass" }; },
      integrationCollectMs: 20,
    });
    db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
    writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
    const task = svc.create({ text: "orphan", projectId: "p1" } as never);
    svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = 'pass', checks_commit = 'abc1234def' WHERE id = ?").run(task.id);
    svc.setLandIntent({ taskId: task.id, who: "human", inCi: true });
    attempts.create({ taskId: task.id, topicId: "deadbeef-topic", idx: 1 } as never);
    expect(attempts.runningCount(task.id)).toBe(1);
    expect(phase.enterCiPhase(task.projectId, task.id)).toBe(true);
    await Bun.sleep(200);
    const got = svc.get(task.id, { projectId: task.projectId })!;
    expect(got.comments.some((c) => c.content.includes("Tolta dalla fase CI"))).toBe(false);
    expect(measured.flat()).toContain(task.id);
  });
});
