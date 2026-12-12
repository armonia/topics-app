/**
 * A word written on a card while it is in the CI phase stops its land: a person who writes "wait" is waiting for
 * an answer, not for a merge. Automation that writes as the user (origin `api` or `mcp`: the delegation queue's
 * reviewer, a coordinator's note) is not that person. On 12/12 an automatic «Revisione automatica: da unire» sent
 * the green card 0680a145 back to an agent with «hai scritto sulla card mentre era in fase CI», twice.
 *
 * @covers LAND-16
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createCiPhase } from "./tasks-ci-phase";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { reopenedByMainRed, MAIN_RED_NOTE } from "../services/red-bounce";
import { UNIT_CI_CHECK } from "../../shared/board-contract";
import { freshDb } from "./tasks-test-support";

let db: Database; let svc: TaskService;
beforeEach(() => { db = freshDb(); svc = createTaskService(db); });

/** A card in review, a person's land asked, and a measure that waits until the test lets it through. */
function cardInPhase() {
  const landed: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const phase = createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: (_p, id) => { landed.push(id); return null; },
    whenLanded: () => null,
    tryAutoLand: async () => undefined,
    integrationRepo: async () => "/repo",
    integrationMeasure: async (_p, ids) => { await gate; return { measured: ids, conflicts: [], verdict: "pass" }; },
    integrationCollectMs: 1,
  });
  const task = svc.create({ text: "split the slow test", projectId: "p1" } as never);
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
  const bar = JSON.stringify([{ name: UNIT_CI_CHECK.cmd, cmd: UNIT_CI_CHECK.cmd, ok: true, code: 0, ms: 1, timedOut: false }]);
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc1234def', checks_state = 'pass', checks_commit = 'abc1234def', checks_json = ? WHERE id = ?").run(bar, task.id);
  expect(phase.enterCiPhase(task.projectId, task.id)).toBe(true);
  return { task, landed, release };
}

describe("a word on a card in the CI phase", () => {
  test("automation writing as the user (api, mcp) does not stop the land", async () => {
    const { task, landed, release } = cardInPhase();
    await Bun.sleep(20);
    svc.addComment({ taskId: task.id, author: "user", content: "Revisione automatica: da unire.", origin: "api" } as never);
    svc.addComment({ taskId: task.id, author: "user", content: "coordinator note", origin: "mcp" } as never);
    release();
    await Bun.sleep(150);
    expect(landed).toEqual([task.id]);
  });

  test("a person's word stops it", async () => {
    const { task, landed, release } = cardInPhase();
    await Bun.sleep(20);
    svc.addComment({ taskId: task.id, author: "user", content: "wait, not this one" } as never);
    release();
    await Bun.sleep(150);
    expect(landed).toEqual([]);
  });
});

describe("the post-land red on main", () => {
  test("an automation note does not clear the mark, a person's word does", () => {
    const red = { author: "system", content: `${MAIN_RED_NOTE}: unit` };
    expect(reopenedByMainRed([red, { author: "user", content: "noted", origin: "api" }])).toBe(true);
    expect(reopenedByMainRed([red, { author: "user", content: "leave it" }])).toBe(false);
  });
});
