/**
 * THE LIVE WEIGHT LEDGER: memory, CPU and disk per card, and what measuring costs.
 *
 * @covers MACHINE-40
 */
import { describe, it, expect } from "bun:test";
import { createCardLiveWeights } from "./card-live-weight";

function ledger(disk: Record<number, number | null> = {}) {
  let t = 1_000_000;
  const l = createCardLiveWeights({ now: () => t, diskBytes: (pid) => disk[pid] ?? null });
  return { l, disk, tick: (ms: number) => { t += ms; } };
}

describe("card live weights", () => {
  it("keeps the current memory and the peak of each card", () => {
    const { l, tick } = ledger();
    l.record([{ taskId: "a", memMB: 500, cpuPct: 2, pids: [] }]);
    tick(10_000);
    l.record([{ taskId: "a", memMB: 300, cpuPct: 5, pids: [] }]);
    const w = l.get("a")!;
    expect(w.memMB).toBe(300);
    expect(w.peakMB).toBe(500);
    expect(w.cpuPct).toBe(5);
    expect(w.peakCpuPct).toBe(5);
    expect(w.samples).toBe(2);
  });

  it("disk is a rate from the per-pid counter deltas; unknown counters read null, never zero", () => {
    const { l, disk, tick } = ledger({ 10: 1_000, 11: 5_000 });
    l.record([{ taskId: "a", memMB: 100, cpuPct: null, pids: [10, 11] }]);
    expect(l.get("a")!.diskBytesPerSec).toBeNull();
    tick(2_000);
    disk[10] = 3_000; disk[11] = 9_000;
    l.record([{ taskId: "a", memMB: 100, cpuPct: null, pids: [10, 11] }]);
    expect(l.get("a")!.diskBytesPerSec).toBe(3_000);
    const { l: blind } = ledger();
    blind.record([{ taskId: "b", memMB: 100, cpuPct: null, pids: [1] }]);
    blind.record([{ taskId: "b", memMB: 100, cpuPct: null, pids: [1] }]);
    expect(blind.get("b")!.diskBytesPerSec).toBeNull();
  });

  it("a card that left the table stays readable for a while, then is forgotten", () => {
    const { l, tick } = ledger();
    l.record([{ taskId: "a", memMB: 400, cpuPct: 1, pids: [] }]);
    tick(10_000);
    l.record([]);
    expect(l.list()).toHaveLength(0);
    expect(l.lastPeakMB("a")).toBe(400);
    tick(11 * 60_000);
    l.record([]);
    expect(l.lastPeakMB("a")).toBeNull();
  });

  it("the sampling cost is the mean CPU per reading over the interval, per core and per machine", () => {
    const { l, tick } = ledger();
    expect(l.cost(16).cpuMsPerSample).toBeNull();
    l.noteCost(20);
    tick(10_000);
    l.noteCost(40);
    const c = l.cost(16);
    expect(c.samples).toBe(2);
    expect(c.cpuMsPerSample).toBe(30);
    expect(c.coreSharePct).toBeCloseTo(0.3, 6);
    expect(c.machinePct).toBeCloseTo(0.3 / 16, 3);
  });
});

describe("the sampler on the beat", () => {
  it("reads the consumption, hands the cards to the ledger and records the CPU it took", async () => {
    const { sampleCardLiveWeights } = await import("../services/card-live-sampler");
    const { l } = ledger();
    let reads = 0;
    let calls = 0;
    const cpu = ((prev?: NodeJS.CpuUsage) => (prev ? { user: 3000, system: 1000 } : { user: 0, system: 0 })) as (prev?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
    await sampleCardLiveWeights(
      { read: async () => { reads++; return null as never; }, cardLoads: () => { calls++; return [{ taskId: "a", memMB: 420, cpuPct: 1, pids: [] }]; } },
      l,
      cpu,
      () => 1_000_000,
    );
    expect(reads).toBe(1);
    expect(calls).toBe(1);
    expect(l.get("a")!.memMB).toBe(420);
    expect(l.cost(1).cpuMsPerSample).toBe(4);
  });
});

describe("a reading expires, and the check tree shares the ledger", () => {
  it("a reading older than two minutes is gone for the admission, but its peak stays for the meter", () => {
    const { l, tick } = ledger();
    l.record([{ taskId: "a", memMB: 500, cpuPct: null, pids: [] }]);
    tick(119_000);
    expect(l.get("a")).not.toBeNull();
    tick(2_000);
    expect(l.get("a")).toBeNull();
    expect(l.lastPeakMB("a")).toBe(500);
    expect(l.list()).toHaveLength(1);
  });

  it("the check tree rides on the card's weight with its own peak, and a finished round leaves nothing", () => {
    const { l } = ledger();
    l.record([{ taskId: "a", memMB: 500, cpuPct: null, pids: [] }]);
    l.noteCheckTree("a", 2048);
    l.noteCheckTree("a", 1024);
    expect(l.get("a")).toMatchObject({ memMB: 500, checkMB: 1024, checkPeakMB: 2048 });
    expect(l.checkPeakMB("a")).toBe(2048);
    l.noteCheckTree("a", null);
    expect(l.get("a")!.checkMB).toBeUndefined();
    expect(l.checkPeakMB("a")).toBeNull();
  });
});

describe("a failing ps does not renew the reading", () => {
  it("the same process table served again is not a new reading: samples stay and the reading ages out", async () => {
    const { sampleCardLiveWeights } = await import("../services/card-live-sampler");
    const { l, tick } = ledger();
    const consumption = { read: async () => null as never, cardLoads: () => [{ taskId: "a", memMB: 420, cpuPct: 1, pids: [] }] };
    const cpu = (() => ({ user: 0, system: 0 })) as (prev?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
    const tableAt = 1_000_000;
    for (let i = 0; i < 20; i++) {
      await sampleCardLiveWeights(consumption, l, cpu, () => tableAt);
      tick(10_000);
    }
    // The table is 200 s old: the reading is expired and counted once.
    expect(l.get("a")).toBeNull();
    expect(l.list()[0]!.samples).toBe(1);
  });

  it("a new table each beat counts each beat", async () => {
    const { sampleCardLiveWeights } = await import("../services/card-live-sampler");
    const { l, tick } = ledger();
    const consumption = { read: async () => null as never, cardLoads: () => [{ taskId: "a", memMB: 420, cpuPct: 1, pids: [] }] };
    const cpu = (() => ({ user: 0, system: 0 })) as (prev?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
    let at = 1_000_000;
    for (let i = 0; i < 3; i++) {
      await sampleCardLiveWeights(consumption, l, cpu, () => at);
      at += 10_000; tick(10_000);
    }
    expect(l.get("a")!.samples).toBe(3);
  });
});
