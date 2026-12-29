/**
 * The recovery round finds a declared wait still in progress and puts it back in the queue.
 * It asks git for the branch first, and the card may change hands before git answers.
 *
 * @covers LOOP-SPAWN-01
 * @covers KANBAN-07
 * @covers KANBAN-RECON-04
 */
import { expect, test } from "bun:test";
import { STEP_OWNERS_DDL } from "../db/test-schema";
import { setCardChoice } from "./step-owners";
import { harness, PID } from "./task-dispatcher-overflow.harness";

function waitingInProgress() {
  const h = harness({ floor: false });
  const ts = new Date(h.now()).toISOString();
  h.db.run("INSERT OR IGNORE INTO topics (id) VALUES ('topic-held')");
  h.db.run(
    `INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, dispatch_attempts, assigned_topic_id, dispatch_state, in_progress_at)
     VALUES ('held', ?, 'a declared wait', 'in_progress', ?, ?, 1, 'topic-held', 'waiting', ?)`,
    [PID, ts, ts, ts],
  );
  return h;
}

test("a wait left in progress goes back to the queue with its branch", async () => {
  const h = waitingInProgress();
  h.svc.branchToKeep = async () => "topics/own-work";
  await h.poll();
  expect(h.task("held")).toMatchObject({ status: "todo", dispatchState: "waiting", priorBranch: "topics/own-work" });
});

test("a turn a person started while git answered keeps its card", async () => {
  const h = waitingInProgress();
  h.svc.branchToKeep = async () => {
    void h.dispatcher.resume("held", "go on like this", { origin: { kind: "person" } });
    return "topics/own-work";
  };
  await h.poll();
  expect(h.turns).toHaveLength(1);
  expect(h.task("held")).toMatchObject({ status: "in_progress", dispatchState: "working", assignedTopicId: "topic-held" });
});

test("a card stopped while git answered stays stopped", async () => {
  const h = waitingInProgress();
  h.svc.branchToKeep = async () => {
    h.db.run("UPDATE tasks SET status = 'backlog', dispatch_state = 'stopped', assigned_topic_id = NULL WHERE id = 'held'");
    return "topics/own-work";
  };
  await h.poll();
  expect(h.task("held")).toMatchObject({ status: "backlog", dispatchState: "stopped" });
});

test("a card archived while git answered is left alone", async () => {
  const h = waitingInProgress();
  h.svc.branchToKeep = async () => {
    h.db.run("UPDATE tasks SET archived = 1 WHERE id = 'held'");
    return "topics/own-work";
  };
  await h.poll();
  expect(h.task("held")).toMatchObject({ status: "in_progress", assignedTopicId: "topic-held" });
});

test("a card whose work goes to a person while git answered is left alone", async () => {
  const h = waitingInProgress();
  for (const statement of STEP_OWNERS_DDL.split(";")) h.db.run(statement);
  h.svc.branchToKeep = async () => {
    setCardChoice(h.db, "held", "work", "person", { actor: "user" });
    return "topics/own-work";
  };
  await h.poll();
  expect(h.svc.agentBarred("held")).toBe(true);
  expect(h.task("held")).toMatchObject({ status: "in_progress", dispatchState: "waiting", assignedTopicId: "topic-held" });
});
