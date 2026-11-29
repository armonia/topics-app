/**
 * A person's land intent stuck behind a bar measured on a DIFFERENT commit
 * says so on the card: `returnToCiPhase` must call `noteStaleChecks` with
 * both shas, not sit mute (card a9093b8e, 28/11: `a467677d` sat 47 minutes,
 * `968b6717` 33, neither one saying why). Pinned here so removing that call
 * turns this test red, not just the 27 others left green.
 *
 * @covers KANBAN-15
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createCiPhase } from "./tasks-ci-phase";
import { createTaskService, type TaskService } from "../services/tasks";
import { freshDb } from "./tasks-test-support";

let db: Database; let svc: TaskService;
beforeEach(() => { db = freshDb(); svc = createTaskService(db); });

function setup() {
  return createCiPhase({
    svc, db, broadcast: () => undefined,
    cardTurnIsLive: () => false,
    landDirect: () => null,
    whenLanded: () => null,
    tryAutoLand: async () => undefined,
  });
}

function approvedAtCommit(taskId: string, commit: string) {
  db.run("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = ? WHERE id = ?", [commit, taskId]);
  svc.setLandIntent({ taskId, who: "human" });
}

function deliverNewCommit(taskId: string, commit: string) {
  db.run("UPDATE tasks SET delivery_commit = ? WHERE id = ?", [commit, taskId]);
}

function measuredGreenOn(taskId: string, commit: string) {
  db.run("UPDATE tasks SET checks_state = 'pass', checks_commit = ? WHERE id = ?", [commit, taskId]);
}

describe("a land intent whose bar is on a different commit than the delivery", () => {
  test("the card gets a service comment naming both shas", async () => {
    const phase = setup();
    const task = svc.create({ text: "ship it", projectId: "p1" } as never);
    approvedAtCommit(task.id, "aaaaaaaa1111");
    deliverNewCommit(task.id, "bbbbbbbb2222");
    measuredGreenOn(task.id, "aaaaaaaa1111");

    const outcome = await phase.returnToCiPhase(task.projectId, task.id);

    expect(outcome).toBe("no");
    const { comments } = svc.get(task.id, { projectId: task.projectId })!;
    const note = comments.find((c) => c.content.includes("aaaaaaaa") && c.content.includes("bbbbbbbb"));
    expect(note).toBeDefined();
  });

  test("called again on the same pair adds no second comment", async () => {
    const phase = setup();
    const task = svc.create({ text: "ship it", projectId: "p1" } as never);
    approvedAtCommit(task.id, "aaaaaaaa1111");
    deliverNewCommit(task.id, "bbbbbbbb2222");
    measuredGreenOn(task.id, "aaaaaaaa1111");

    await phase.returnToCiPhase(task.projectId, task.id);
    await phase.returnToCiPhase(task.projectId, task.id);

    const { comments } = svc.get(task.id, { projectId: task.projectId })!;
    const notes = comments.filter((c) => c.content.includes("aaaaaaaa") && c.content.includes("bbbbbbbb"));
    expect(notes.length).toBe(1);
  });
});
