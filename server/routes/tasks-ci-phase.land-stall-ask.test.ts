/**
 * A land that already handed the card to a person (`land-stall.ts`: the bar never answered, or the base could not
 * be refreshed) keeps its own reason. The CI phase's generic "the land after the green CI did not go" must not
 * overwrite it: that line sends a person to read the thread for a cause the card already states.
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

/** A card in the CI phase whose land, once the measure is green, sets `ask` (or nothing) and settles as skipped. */
function cardWhoseLandAsks(ask: string | null) {
  const phase = createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: (projectId: string, id: string) => {
      if (ask) svc.update({ taskId: id, actor: "human", by: "system", projectId, patch: { humanAsk: ask } });
      return null;
    },
    whenLanded: () => Promise.resolve({ outcome: "skipped", reason: "stopped" }),
    tryAutoLand: async () => undefined,
    integrationRepo: async () => "/repo",
    integrationMeasure: async (_p: string, ids: string[]) => ({ measured: ids, conflicts: [], verdict: "pass" }),
    integrationCollectMs: 1,
  } as never);
  const task = svc.create({ text: "land stall", projectId: "p1" } as never);
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
  const bar = JSON.stringify([{ name: UNIT_CI_CHECK.cmd, cmd: UNIT_CI_CHECK.cmd, ok: true, code: 0, ms: 1, timedOut: false }]);
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = 'pass', checks_commit = 'abc1234def', checks_json = ? WHERE id = ?").run(bar, task.id);
  expect(phase.enterCiPhase(task.projectId, task.id)).toBe(true);
  return task;
}

describe("the CI phase after a land that handed the card to a person", () => {
  test("the land's own reason stays on the card", async () => {
    const task = cardWhoseLandAsks("Land fermo: il land aspetta un verdetto della barra dalle 09:00 (3 giri)");
    await Bun.sleep(200);
    expect(svc.get(task.id)!.task.humanAsk).toBe("Land fermo: il land aspetta un verdetto della barra dalle 09:00 (3 giri)");
  });

  test("a land refused with no reason of its own still gets the CI phase's question", async () => {
    const task = cardWhoseLandAsks(null);
    await Bun.sleep(200);
    expect(svc.get(task.id)!.task.humanAsk ?? "").toContain("il land dopo la CI verde non è andato");
  });
});
