/**
 * THE LIVE WEIGHT OF A CARD (`card-live-weight.ts`).
 *
 *  1. a process is the card's whose folder holds its cwd, or its parent's;
 *  2. our own roots are never a card's, and nothing outside our subtree is;
 *  3. memory is the sum of the card's rows, the peak is kept for the flight;
 *  4. CPU and disk are deltas over the window, null on the first reading;
 *  5. two cards in one folder split their processes and say `ambiguous`;
 *  6. the sampler measures and publishes its own cost.
 *
 * @covers KANBAN-159
 * @covers RES-ATTR-14
 */
import { describe, it, expect } from "bun:test";
import { createCardLiveWeightMeter, pathWithin } from "./card-live-weight";
import type { PsRow } from "./fleet-summary";
import type { DiskIoBytes } from "./proc-disk-io";

function row(pid: number, ppid: number, footprintMB: number, cpuSeconds = 0, command = "x"): PsRow {
  return { pid, ppid, rssKB: footprintMB * 2 * 1000, footprintKB: (footprintMB * 1e6) / 1024, cpu: 0, cpuSeconds, command };
}

function meter(opts: { cwd: Record<number, string>; io?: Record<number, DiskIoBytes>; cores?: number }) {
  let t = 1_000_000;
  let mono = 0;
  const m = createCardLiveWeightMeter({
    cwdOf: (pid) => opts.cwd[pid] ?? null,
    diskIo: (pid) => opts.io?.[pid] ?? null,
    cores: () => opts.cores ?? 4,
    now: () => t,
    clock: () => mono,
  });
  return { m, advance: (ms: number) => { t += ms; }, spend: (ms: number) => { mono += ms; } };
}

const SERVER = 100;
const BROKER = 200;

describe("pathWithin", () => {
  it("matches on a path boundary only", () => {
    expect(pathWithin("/wt/a", "/wt/a")).toBe(true);
    expect(pathWithin("/wt/a/src", "/wt/a")).toBe(true);
    expect(pathWithin("/wt/ab", "/wt/a")).toBe(false);
    expect(pathWithin("/wt/a", "/wt/a/")).toBe(true);
  });
});

describe("card live weight", () => {
  it("pins a process to the card whose folder holds its cwd, and its children with it", () => {
    const cwd = { [SERVER]: "/wt/a", [BROKER]: "/", 201: "/wt/a", 202: "/tmp/test-xyz", 301: "/wt/b", 400: "/wt/a" };
    const { m } = meter({ cwd });
    const rows = [
      row(SERVER, 1, 300), row(BROKER, SERVER, 40),
      row(201, BROKER, 50), // turn host of card A
      row(202, 201, 700), // a test runner that chdir'ed away: still A's
      row(301, BROKER, 60), // turn host of card B
      row(400, 1, 9000), // outside our subtree, in A's folder: never A's
    ];
    m.sample(rows, [SERVER, BROKER], [{ taskId: "A", cwd: "/wt/a" }, { taskId: "B", cwd: "/wt/b" }]);
    const a = m.reading("A")!;
    const b = m.reading("B")!;
    expect(a.memGB).toBeCloseTo(0.75, 5);
    expect(a.processCount).toBe(2);
    expect(b.memGB).toBeCloseTo(0.06, 5);
    // The server runs in A's folder and still is nobody's.
    expect(m.totals().memGB).toBeCloseTo(0.81, 5);
  });

  it("keeps the peak of the flight and drops it when the card leaves", () => {
    const cwd = { 201: "/wt/a", 202: "/wt/a" };
    const { m, advance } = meter({ cwd });
    const card = [{ taskId: "A", cwd: "/wt/a" }];
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 50), row(202, 201, 1500)], [SERVER], card);
    advance(10_000);
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 50)], [SERVER], card);
    expect(m.reading("A")!.memGB).toBeCloseTo(0.05, 5);
    expect(m.reading("A")!.peakMemGB).toBeCloseTo(1.55, 5);
    advance(10_000);
    m.sample([row(SERVER, 1, 1)], [SERVER], []);
    expect(m.reading("A")).toBeNull();
  });

  it("reads CPU and disk as deltas over the window, null on the first reading", () => {
    const cwd = { 201: "/wt/a" };
    const io: Record<number, DiskIoBytes> = { 201: { readBytes: 1000, writeBytes: 0 } };
    const { m, advance } = meter({ cwd, io, cores: 4 });
    const card = [{ taskId: "A", cwd: "/wt/a" }];
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 50, 10)], [SERVER], card);
    expect(m.reading("A")!.cpuPct).toBeNull();
    expect(m.reading("A")!.diskReadBps).toBeNull();
    advance(10_000);
    io[201] = { readBytes: 1000 + 5_000_000, writeBytes: 2_000_000 };
    // 20 s of CPU in 10 s on 4 cores = two cores = 50% of the machine.
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 50, 30)], [SERVER], card);
    const r = m.reading("A")!;
    expect(r.cpuPct).toBeCloseTo(50, 5);
    expect(r.diskReadBps).toBeCloseTo(500_000, 5);
    expect(r.diskWriteBps).toBeCloseTo(200_000, 5);
    expect(r.netBps).toBeNull();
  });

  it("counts a process born inside the window for all of its counters", () => {
    const cwd = { 201: "/wt/a", 202: "/wt/a" };
    const { m, advance } = meter({ cwd, cores: 1 });
    const card = [{ taskId: "A", cwd: "/wt/a" }];
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 50, 0)], [SERVER], card);
    advance(10_000);
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 50, 0), row(202, 201, 300, 5)], [SERVER], card);
    expect(m.reading("A")!.cpuPct).toBeCloseTo(50, 5);
  });

  it("splits two cards working in the same folder and says so", () => {
    const cwd = { 201: "/repo", 301: "/repo" };
    const { m } = meter({ cwd });
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 100), row(301, SERVER, 300)], [SERVER],
      [{ taskId: "A", cwd: "/repo" }, { taskId: "B", cwd: "/repo" }]);
    expect(m.reading("A")!.memGB).toBeCloseTo(0.2, 5);
    expect(m.reading("A")!.ambiguous).toBe(true);
    expect(m.reading("B")!.memGB).toBeCloseTo(0.2, 5);
  });

  it("prefers the deepest folder: a worktree inside the project is the worktree card's", () => {
    const cwd = { 201: "/repo/.worktrees/x/src" };
    const { m } = meter({ cwd });
    m.sample([row(SERVER, 1, 1), row(201, SERVER, 100)], [SERVER],
      [{ taskId: "inplace", cwd: "/repo" }, { taskId: "wt", cwd: "/repo/.worktrees/x" }]);
    expect(m.reading("wt")!.memGB).toBeCloseTo(0.1, 5);
    expect(m.reading("inplace")!.memGB).toBe(0);
  });

  it("asks the cwd only of processes no parent has pinned yet", () => {
    let asked = 0;
    const m = createCardLiveWeightMeter({
      cwdOf: (pid) => { asked++; return pid === 201 ? "/wt/a" : "/elsewhere"; },
      diskIo: () => null,
      cores: () => 1,
    });
    const rows = [row(SERVER, 1, 1), row(201, SERVER, 1), ...Array.from({ length: 50 }, (_, i) => row(1000 + i, 201, 1))];
    m.sample(rows, [SERVER], [{ taskId: "A", cwd: "/wt/a" }]);
    expect(m.reading("A")!.processCount).toBe(51);
    expect(asked).toBe(1);
  });

  it("measures its own cost as a share of one core", () => {
    const { m, advance, spend } = meter({ cwd: {} });
    m.sample([row(SERVER, 1, 1)], [SERVER], []);
    spend(9_998); advance(9_998);
    // The second sample is the one that takes time: 2 ms out of 10 s = 0.02%.
    const m2 = createCardLiveWeightMeter({
      cwdOf: () => null, diskIo: () => null, cores: () => 1,
      clock: (() => { const ticks = [0, 1, 10_000, 10_002]; let i = 0; return () => ticks[Math.min(i++, ticks.length - 1)]!; })(),
    });
    m2.sample([row(SERVER, 1, 1)], [SERVER], []);
    m2.sample([row(SERVER, 1, 1)], [SERVER], []);
    const c = m2.cost();
    expect(c.samples).toBe(2);
    expect(c.busyMs).toBeCloseTo(3, 5);
    expect(c.percentOfOneCore).toBeCloseTo((3 / 10_002) * 100, 5);
    expect(c.maxSampleMs).toBeCloseTo(2, 5);
    expect(m.cost().percentOfOneCore).toBeNull();
  });
});
