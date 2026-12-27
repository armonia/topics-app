/**
 * A launch still on its way to the node is not a restart orphan. Split out of
 * task-dispatcher-remote-node.test.ts, on the same shared bench.
 *
 * @covers KANBAN-76
 * @covers KANBAN-CLOUD-ROUND-01
 */
import { describe, it, expect } from "bun:test";
import { TASK, harness, flush, poll, dispatch } from "./task-dispatcher-remote-node-test-support";

describe("a launch still on its way to the node is not a restart orphan", () => {
  it("a reconcile during the slow part of the launch leaves the card alone, and the node gets ONE run", async () => {
    // 2026-11-03: the push of the card's branch held the launch for seconds
    // before `beginRun`; the reconcile read "in_progress, no slot", requeued
    // with the server-restart note, and the card was launched twice.
    let release: (v: string) => void = () => {};
    const gate = new Promise<string>((r) => { release = r; });
    const h = harness({ originUrlOf: () => gate });
    h.seed();
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");

    await poll(h);
    expect(h.comments().some((c) => c.content.includes("Il server è ripartito"))).toBe(false);
    expect(h.task().status).toBe("in_progress");
    await dispatch(h);

    release("git@github.com:acme/alpha.git");
    await flush(40);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
    expect(h.task().status).toBe("in_progress");
  });
});

// 27/12, card 5d46ee3e: what tells the cloud node that the session it kept is from an older round.
describe("a sent back card tells the node when its round opened", () => {
  it("the launch after a send-back carries its time; a first launch carries none", async () => {
    const first = harness();
    first.seed();
    await dispatch(first);
    expect(first.created[0]!.body).not.toHaveProperty("roundAt");

    const h = harness();
    h.seed();
    h.db.run(
      "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('back', ?, 'attilio', 'review→todo', 'status', ?)",
      [TASK, "2026-09-06T09:50:00.000Z"],
    );
    await dispatch(h);
    expect(h.created[0]!.body).toMatchObject({ roundAt: "2026-09-06T09:50:00.000Z" });
  });
});
