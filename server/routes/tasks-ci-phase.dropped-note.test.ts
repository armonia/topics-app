/**
 * A card the queue drops (no longer wanted) leaves the CI column AND says why, with or without an open
 * question: a silent exit leaves it invisible. Entered through the real CI phase, no git.
 *
 * @covers LAND-17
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

async function dropWith(humanAsk: string | null) {
  const phase = createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: () => null,
    whenLanded: () => null,
    tryAutoLand: async () => undefined,
    integrationRepo: async () => "/repo",
    integrationMeasure: async (_p, ids) => ({ measured: ids, conflicts: [], verdict: "pass" }),
    integrationCollectMs: 20,
  });
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  const task = svc.create({ text: "drop me", projectId: "p1" } as never);
  svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = 'pass', checks_commit = 'abc1234def' WHERE id = ?").run(task.id);
  expect(phase.enterCiPhase(task.projectId, task.id)).toBe(true);
  // The card stops being wanted before the queue's collect window ends.
  db.prepare("UPDATE tasks SET human_ask = ?, archived = ? WHERE id = ?").run(humanAsk, humanAsk ? 0 : 1, task.id);
  await Bun.sleep(150);
  return svc.get(task.id, { projectId: task.projectId })!;
}

describe("a card dropped from the CI queue", () => {
  test("with an open question: stage cleared, note carries the question", async () => {
    const got = await dropWith("Decidi tu");
    expect(got.task.stage ?? null).toBeNull();
    expect(got.comments.some((c) => c.content.includes("Tolta dalla fase CI: Decidi tu"))).toBe(true);
  });

  test("without a question: stage cleared and a fallback note anyway", async () => {
    const got = await dropWith(null);
    // Not wanted for another reason: the archived flag.
    expect(got.task.stage ?? null).toBeNull();
    expect(got.comments.some((c) => c.content.includes("Tolta dalla fase CI: nessuna domanda registrata"))).toBe(true);
  });
});
