/**
 * @covers MACHINE-47
 *
 * Work stealing through the real dispatcher: a card the overflow placed on a
 * machine that cannot take it moves to one with a free seat.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { CLOUD, PC, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { STEAL_AFTER_MS } from "./dispatch-fleet-plan";

const QUEUED = "card-in-fila";

// The service stamps rows (in_progress_at, the skip deadline) with the wall clock and the
// harness moves its own: they are kept the same, or a skip reads as already expired.
function synced(h: ReturnType<typeof harness>) {
  setSystemTime(new Date(h.now()));
  return h;
}
afterEach(() => setSystemTime());

function placedBy(h: ReturnType<typeof harness>, id: string, machineId: string, overflowed: boolean, agoMs: number) {
  h.seed(id, { machineId });
  h.db.run("UPDATE tasks SET overflowed_at = ? WHERE id = ?", [overflowed ? new Date(h.now() - agoMs).toISOString() : null, id]);
}

/** The PC runs as many cards as it has seats, without seeding live rows the remote lane would poll. */
function pcFull(h: ReturnType<typeof harness>) {
  const real = h.svc.countRunningOnMachine.bind(h.svc);
  h.svc.countRunningOnMachine = (id: string, except?: string) => (id === PC ? 2 : real(id, except));
}

describe("work stealing: a queued card leaves a machine with no room", () => {
  it("a card the overflow put on a full PC moves to the cloud's free seat", async () => {
    const h = synced(harness({ pcSlots: 2 }));
    placedBy(h, QUEUED, PC, true, STEAL_AFTER_MS + 60_000);
    pcFull(h);
    await settleTwoRounds(h);
    expect(h.task(QUEUED).machineId).toBe(CLOUD);
  });

  it("not before STEAL_AFTER_MS: a node between two readings is not abandoned", async () => {
    const h = synced(harness({ pcSlots: 2 }));
    placedBy(h, QUEUED, PC, true, 0);
    pcFull(h);
    await h.tick();
    expect(h.task(QUEUED).machineId).toBe(PC);
  });

  it("a card a person pinned to the full PC stays there", async () => {
    const h = synced(harness({ pcSlots: 2 }));
    placedBy(h, QUEUED, PC, false, STEAL_AFTER_MS + 60_000);
    pcFull(h);
    await settleTwoRounds(h);
    expect(h.task(QUEUED).machineId).toBe(PC);
  });

  it("a card held on the cloud by the cloud's pace moves to the PC's free seat", async () => {
    const h = synced(harness({ paceReason: "il cloud spende più del suo ritmo" }));
    placedBy(h, QUEUED, CLOUD, true, STEAL_AFTER_MS + 60_000);
    await settleTwoRounds(h);
    expect(h.task(QUEUED).machineId).toBe(PC);
  });
});

describe("work stealing: a run the node keeps in its own queue", () => {
  it("leaves the node after STEAL_AFTER_MS when another machine has a seat", async () => {
    const opts = { cloudOnline: false, runReport: () => ({ status: "todo", dispatchState: "queued" }) };
    const h = synced(harness(opts));
    h.seed(QUEUED);
    await settleTwoRounds(h);
    expect(h.task(QUEUED).machineId).toBe(PC);
    expect(h.task(QUEUED).status).toBe("in_progress");
    // Still queued over there: the first polls keep it.
    await h.poll();
    expect(h.task(QUEUED).status).toBe("in_progress");
    expect(h.cancels).toEqual([]);
    // Now the cloud has a free seat and the node still has not started it.
    h.advance(STEAL_AFTER_MS + 60_000);
    synced(h);
    opts.cloudOnline = true;
    await h.poll();
    expect(h.cancels).toHaveLength(1);
    // Requeued off the node, it starts at once where the seat is.
    expect(h.task(QUEUED).machineId).toBe(CLOUD);
    expect(h.task(QUEUED).overflowSkipMachines).toContain(PC);
  });
});
