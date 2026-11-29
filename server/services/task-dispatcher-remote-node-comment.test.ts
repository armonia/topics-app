/**
 * A person's comment written after a node run was created never reached the node: the brief is cut
 * once, at creation, and a run queued behind a heavy task starts an hour later with the old thread.
 * The run is cancelled and the card goes back to the queue, so the new run's brief carries the comment.
 * @covers KANBAN-129
 */
import { describe, it, expect } from "bun:test";
import { TASK, report, delegatedPolicy, harness, flush, dispatch, poll } from "./task-dispatcher-remote-node-test-support";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REVIEW_COMMENT = "fix the injection hole in the inbox parser";

async function launched() {
  const h = harness({ readRun: () => Promise.resolve(report({ status: "in_progress" })) });
  h.seed();
  await dispatch(h);
  expect(h.task().status).toBe("in_progress");
  expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
  await sleep(5);
  return h;
}

describe("a comment written after the node run was created", () => {
  it("from a person: the old run is cancelled, the new run's brief carries the comment, one note", async () => {
    const h = await launched();
    h.svc.addComment({ taskId: TASK, author: "user", content: REVIEW_COMMENT });

    await poll(h);
    await flush();

    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(true);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(2);
    expect((h.created.at(-1)?.body as { description?: string }).description).toContain(REVIEW_COMMENT);
    expect(((h.created[0]?.body as { description?: string }).description ?? "")).not.toContain(REVIEW_COMMENT);
    const notes = h.comments().filter((c) => c.content.startsWith("Il tuo commento è arrivato alla corsa nuova")); // allow-italian: the note the card really carries
    expect(notes).toHaveLength(1);
  });

  for (const author of ["system", "dispatcher", "agent", "agent:worker-1"]) {
    it(`from ${author}: nothing is cancelled`, async () => {
      const h = await launched();
      h.svc.addComment({ taskId: TASK, author, content: "a note that is not a person's" });
      await poll(h);
      expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
      expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
    });
  }

  it("a service row does not cancel", async () => {
    const h = await launched();
    h.svc.addComment({ taskId: TASK, author: "user", kind: "service", content: "bookkeeping" });
    await poll(h);
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
  });

  it("from a person after a server restart: the rebuilt slot still cancels and the new brief carries it", async () => {
    const h = await launched();
    h.svc.addComment({ taskId: TASK, author: "user", content: REVIEW_COMMENT });
    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);

    await afterRestart.reconcile({ reason: "poll" });
    await flush();

    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(true);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(2);
    expect((h.created.at(-1)?.body as { description?: string }).description).toContain(REVIEW_COMMENT);
  });

  it("a delegated run is not cancelled: its relaunch would carry the same brief", async () => {
    const policy = delegatedPolicy();
    const h = harness({ readRun: () => Promise.resolve(report({ status: "in_progress" })) }, { delegatedPolicyForTask: () => policy });
    h.seed();
    h.db.run("UPDATE tasks SET delegated_start_capability_id = 'capability-confined' WHERE id = ?", [TASK]);
    await dispatch(h);
    await sleep(5);
    h.svc.addComment({ taskId: TASK, author: "user", content: REVIEW_COMMENT });
    await poll(h);
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(h.comments().some((c) => c.content.startsWith("Il tuo commento è arrivato"))).toBe(false); // allow-italian: the note the card really carries
  });
});
