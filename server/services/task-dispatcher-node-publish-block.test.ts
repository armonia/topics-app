/**
 * A machine that returned a card without its branch is excluded for that repository, and the
 * card goes back in the queue instead of reaching review with «fix what is missing».
 * Card b9ad8ee1.
 *
 * @covers KANBAN-NODE-PUBLISH-BLOCK-01
 */
import { describe, it, expect } from "bun:test";
import { harness, dispatch, poll, report, TASK } from "./task-dispatcher-remote-node-test-support";
import { createPublishBlocks } from "./node-publish-block";
import { pickOverflowMachine, type OverflowMachine } from "./dispatch-overflow";

describe("card tornata senza ramo", () => {
  it("is requeued with a note, moved off the machine, and that machine is blocked for that project", async () => {
    const list = (): OverflowMachine[] => [
      { id: "node-1", name: "first", kind: "node", online: true, slots: 2 },
      { id: "node-2", name: "second", kind: "node", online: true, slots: 2 },
    ];
    const h = harness({
      bundle: new Uint8Array([9, 9]),
      planted: { planted: false, commit: null, commitCount: 0, reason: "GitHub ha rifiutato il push (403)" },
      readRun: () => Promise.resolve(report({ status: "review", deliveryBranch: "topics/corsa-remota", baseSha: "1234abcd" })),
    }, { overflowMachines: list });
    h.db.run("INSERT INTO machines (id) VALUES ('node-2')");
    h.seed();
    await dispatch(h);
    await poll(h, 2);
    expect(h.comments().some((c) => c.content.startsWith("Ramo non consegnato dal nodo") && c.content.includes("403"))).toBe(true);
    // Back in the queue and moved: the card never returns to the machine that could not publish.
    expect(h.task().machineId).toBe("node-2");
    expect(h.comments().some((c) => c.content.startsWith("Spostata da"))).toBe(true);
  });
});

describe("nodo che non pubblica", () => {
  const cloud: OverflowMachine = { id: "c", name: "cloud", kind: "cloud", online: true };
  const node: OverflowMachine = { id: "n", name: "node", kind: "node", online: true, slots: 2 };
  const opts = { cloudCredit: true, githubOrigin: true, model: null, load: () => 0, cloudFirst: true };

  it("is excluded for the repo of the failed card, the next card goes elsewhere", () => {
    const b = createPublishBlocks();
    b.block("c", "p1", 0);
    const choose = (project: string) => pickOverflowMachine([cloud, node], { ...opts, wakeBlocked: (id) => b.isBlocked(id, project, 1) })?.id;
    expect(choose("p1")).toBe("n");
    expect(choose("p2")).toBe("c");
  });

  it("is a choice again once the block expires", () => {
    const b = createPublishBlocks();
    b.block("c", "p1", 1000, 500);
    expect(b.isBlocked("c", "p1", 1400)).toBe(true);
    expect(b.isBlocked("c", "p1", 1600)).toBe(false);
  });
});
