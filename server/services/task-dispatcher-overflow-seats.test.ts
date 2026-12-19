/**
 * Seats of a node held by cards in progress: a card delivered and waiting for
 * its PR's CI keeps `in_progress` with no run open on the node, and holds no
 * seat. Only an open run (or a launch under way) does, as in `countOnMachine`.
 *
 * @covers MACHINE-35
 */
import { describe, it, expect } from "bun:test";
import { PC, CARD, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";

/** `n` cards on the PC in progress: `open` = a run still at work there, otherwise delivered with the run closed. */
function inProgressOnPc(h: ReturnType<typeof harness>, prefix: string, n: number, open: boolean) {
  for (let i = 0; i < n; i++) {
    const id = `${prefix}-${i}`;
    h.seed(id, { machineId: PC });
    h.db.run(
      "UPDATE tasks SET status = 'in_progress', dispatch_state = ?, node_run_open = ?, dispatch_attempts = 1 WHERE id = ?",
      [open ? "working" : "delivered", open ? 1 : 0, id],
    );
  }
}

describe("a card pinned to a machine whose seats are held by cards in progress", () => {
  it("delivered cards waiting for CI do not fill the node: a 5-seat node with 10 of them and 1 at work takes the pinned card", async () => {
    const h = harness({ floor: false, pcSlots: 5 });
    inProgressOnPc(h, "delivered", 10, false);
    inProgressOnPc(h, "at-work", 1, true);
    h.seed(CARD, { machineId: PC });
    expect(h.svc.countRunningOnMachine(PC, CARD)).toBe(1);
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toContain(CARD);
    expect(h.task(CARD).status).toBe("in_progress");
  });
  it("5 cards really at work fill a 5-seat node: the pinned card stays in todo", async () => {
    const h = harness({ floor: false, pcSlots: 5 });
    inProgressOnPc(h, "at-work", 5, true);
    h.seed(CARD, { machineId: PC });
    expect(h.svc.countRunningOnMachine(PC, CARD)).toBe(5);
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).not.toContain(CARD);
    expect(h.task(CARD).status).toBe("todo");
    expect(h.task(CARD).dispatchAttempts ?? 0).toBe(0);
  });
});
