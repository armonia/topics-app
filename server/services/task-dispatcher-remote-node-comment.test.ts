/**
 * A person's comment written after a node run was created never reached the node: the brief is cut
 * once, at creation, and a run queued behind a heavy task starts an hour later with the old thread.
 * The run is cancelled and the card goes back to the queue, so the new run's brief carries the comment.
 * @covers KANBAN-133
 */
import { describe, it, expect } from "bun:test";
import { NOTE_STOPPED_BY_HUMAN, PARKED_STOPPED } from "../../shared/board";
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

  it("a quiet note from a person does not cancel: quiet means annotation, not a word for the agent", async () => {
    const h = await launched();
    h.svc.addComment({ taskId: TASK, author: "user", quiet: true, content: REVIEW_COMMENT });
    await poll(h);
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  it("Stop landing while cancelRun is in the air leaves the card parked, with no relaunch", async () => {
    const h = harness({
      readRun: () => Promise.resolve(report({ status: "in_progress" })),
      cancelRun: () => {
        // The cancel call is already on the wire when the human clicks Stop.
        h.svc.release({ taskId: TASK, requeue: false, by: "user", reason: NOTE_STOPPED_BY_HUMAN, parkState: PARKED_STOPPED });
        return Promise.resolve();
      },
    });
    h.seed();
    await dispatch(h);
    await sleep(5);
    h.svc.addComment({ taskId: TASK, author: "user", content: REVIEW_COMMENT });

    await poll(h);
    await flush();

    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(true);
    expect(h.task().status).toBe("backlog");
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
    expect(h.comments().some((c) => c.content.startsWith("Il tuo commento è arrivato"))).toBe(false); // allow-italian: the note the card really carries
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

  it("Stop's own note, signed as the human, never counts as a late comment and never relaunches a parked card", async () => {
    const h = await launched();
    // The Stop button: same shape a person's comment has (`author: 'user'`, `kind: 'comment'`),
    // parks the card in backlog with the node slot still `inFlight` — exactly what a real Stop leaves behind.
    h.svc.release({ taskId: TASK, requeue: false, by: "user", reason: NOTE_STOPPED_BY_HUMAN, parkState: PARKED_STOPPED });

    await poll(h);
    await flush();

    // A stopped card's run is cut on the node (that is the point of Stop), but never relaunched.
    expect(h.created.length).toBe(1);
    expect(h.task().status).toBe("backlog");
    expect(h.comments().some((c) => c.content.startsWith("Il tuo commento è arrivato"))).toBe(false); // allow-italian: the note the card really carries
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
