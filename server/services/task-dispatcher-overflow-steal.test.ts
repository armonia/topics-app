/**
 * @covers MACHINE-72
 *
 * Work stealing through the real dispatcher: a card the overflow placed on a
 * machine that cannot take it moves to one with a free seat.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { CLOUD, PC, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { STEAL_AFTER_MS, WORK_KIND_MB } from "./dispatch-fleet-plan";
import type { MachineCapabilities } from "./machine-capabilities";

const QUEUED = "card-in-fila";

/** What a node answers for a run it keeps in its own queue: the whole report, as `readRun` returns it. */
const QUEUED_REPORT = {
  status: "todo", dispatchState: "queued", dispatchError: null, comments: [],
  deliveryBranch: null, deliveryCommit: null, baseSha: null, stat: null,
  reason: null, archived: false, usage: { tokens: 0, cacheReadTokens: 0, costCents: 0 }, aliveAt: null,
};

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
    const opts = { cloudOnline: false, runReport: () => QUEUED_REPORT };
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

describe("the node's free memory is priced at the card being placed", () => {
  function pcWith(freeMb: number, priceMb: number) {
    const clock = { now: () => 0 };
    let hh: ReturnType<typeof harness> | null = null;
    // The node reads its own memory again each round: every card it holds has taken its price.
    const held = () => (hh ? (hh.db.query("SELECT COUNT(*) AS n FROM tasks WHERE machine_id = ?").get(PC) as { n: number }).n : 0);
    const h = harness({ cloudOnline: false, pcSlots: 20, pcResources: () => ({ freeMemoryMb: freeMb - held() * priceMb, cpuBusyPercent: 10, cpuClosed: false, resourcesAtMs: clock.now() }) });
    clock.now = h.now;
    hh = h;
    return synced(h);
  }
  const onPc = (h: ReturnType<typeof harness>, ids: string[]) => ids.filter((id) => h.task(id).machineId === PC).length;

  it("room for one CLI card takes one of two CLI cards and both of two native ones", async () => {
    const free = 4096 + 4096;
    const cli = pcWith(free, WORK_KIND_MB.cli);
    cli.seed("a"); cli.seed("b");
    await settleTwoRounds(cli);
    expect(onPc(cli, ["a", "b"])).toBe(1);
    const native = pcWith(free, WORK_KIND_MB.native);
    for (const id of ["a", "b"]) { native.seed(id); native.db.run("UPDATE tasks SET topics_routing = 1 WHERE id = ?", [id]); }
    await settleTwoRounds(native);
    expect(onPc(native, ["a", "b"])).toBe(2);
  });
});

describe("work stealing: only where the card could actually run", () => {
  it("a card that needs a tool the cloud lacks is not unpinned for the cloud's seat", async () => {
    const h = synced(harness({ pcSlots: 2, pcCaps: { os: "windows", tools: ["photoshop"], secrets: [] } }));
    placedBy(h, QUEUED, PC, true, STEAL_AFTER_MS + 60_000);
    h.db.run("UPDATE tasks SET requires = ? WHERE id = ?", [JSON.stringify(["tool:photoshop"]), QUEUED]);
    pcFull(h);
    await settleTwoRounds(h);
    expect(h.task(QUEUED).machineId).toBe(PC);
    expect(h.task(QUEUED).overflowSkipMachines ?? []).toEqual([]);
  });

  it("a run a person sent to the node (no overflowedAt) stays in the node's queue", async () => {
    const opts = { cloudOnline: false, runReport: () => QUEUED_REPORT };
    const h = synced(harness(opts));
    h.seed(QUEUED);
    await settleTwoRounds(h);
    h.db.run("UPDATE tasks SET overflowed_at = NULL WHERE id = ?", [QUEUED]);
    h.advance(STEAL_AFTER_MS + 60_000);
    synced(h);
    opts.cloudOnline = true;
    await h.poll();
    expect(h.cancels).toEqual([]);
    expect(h.task(QUEUED).machineId).toBe(PC);
  });
});

describe("work stealing on the node: the same rules as the queued card", () => {
  /** A card the overflow sent to the node, which keeps it queued; the cloud comes online later. */
  async function queuedOnNode(extra: { pcCaps?: MachineCapabilities; requires?: string[] } = {}) {
    const opts = { cloudOnline: false, runReport: () => QUEUED_REPORT, ...(extra.pcCaps ? { pcCaps: extra.pcCaps } : {}) };
    const h = synced(harness(opts));
    h.seed(QUEUED);
    if (extra.requires) h.db.run("UPDATE tasks SET requires = ? WHERE id = ?", [JSON.stringify(extra.requires), QUEUED]);
    await settleTwoRounds(h);
    expect(h.task(QUEUED).machineId).toBe(PC);
    expect(h.task(QUEUED).status).toBe("in_progress");
    return { h, opts };
  }

  it("not before STEAL_AFTER_MS, even with a free seat elsewhere", async () => {
    const { h, opts } = await queuedOnNode();
    opts.cloudOnline = true;
    // A minute short of STEAL_AFTER_MS since the node took it.
    h.advance(Date.parse(h.task(QUEUED).inProgressAt!) + STEAL_AFTER_MS - 60_000 - h.now());
    synced(h);
    await h.poll();
    expect(h.cancels).toEqual([]);
    expect(h.task(QUEUED).machineId).toBe(PC);
    expect(h.task(QUEUED).status).toBe("in_progress");
  });

  it("a card that needs a tool the cloud lacks is not cancelled for the cloud's seat", async () => {
    const { h, opts } = await queuedOnNode({ pcCaps: { os: "windows", tools: ["photoshop"], secrets: [] }, requires: ["tool:photoshop"] });
    opts.cloudOnline = true;
    h.advance(STEAL_AFTER_MS + 60_000);
    synced(h);
    await h.poll();
    expect(h.cancels).toEqual([]);
    expect(h.task(QUEUED).machineId).toBe(PC);
    expect(h.task(QUEUED).status).toBe("in_progress");
  });

  it("a run the node did not cancel keeps the card there: no second launch", async () => {
    const { h, opts } = await queuedOnNode();
    opts.cloudOnline = true;
    h.advance(STEAL_AFTER_MS + 60_000);
    synced(h);
    h.failCancel.current = true;
    await h.poll();
    expect(h.task(QUEUED).machineId).toBe(PC);
    expect(h.task(QUEUED).status).toBe("in_progress");
    await h.tick();
    expect(h.created.filter((c) => c.originTaskId === QUEUED)).toHaveLength(1);
  });
});
