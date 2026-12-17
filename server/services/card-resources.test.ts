/** @covers MACHINE-40 MACHINE-41 */
import { describe, expect, test } from "bun:test";
import { createCardResourceSampler, ownerOfCwd } from "./card-resources";
import type { ProcReading } from "../lib/proc-resources";

const proc = (p: Partial<ProcReading>): ProcReading => ({ cwd: null, memKB: null, cpuNs: null, diskReadBytes: null, diskWriteBytes: null, name: null, ...p });

describe("a process belongs to the card whose worktree it stands in", () => {
  const roots = [{ dir: "/wt/app/", taskId: "outer" }, { dir: "/wt/app/nested/", taskId: "inner" }];
  test("inside, deepest wins, a prefix of the name is not inside", () => {
    expect(ownerOfCwd("/wt/app", roots)).toBe("outer");
    expect(ownerOfCwd("/wt/app/client", roots)).toBe("outer");
    expect(ownerOfCwd("/wt/app/nested/x", roots)).toBe("inner");
    expect(ownerOfCwd("/wt/application", roots)).toBeNull();
    expect(ownerOfCwd("/home/me", roots)).toBeNull();
  });
});

function harness() {
  let t = 0;
  let clockMs = 0;
  // pid 1 init, 100 server (cwd main checkout), 200 turn host of card A in its
  // worktree, 201 its bash command that cd'd elsewhere, 300 a check of card B,
  // 400 a stranger, 500 a process of a worktree with no card.
  const table = new Map<number, number[]>([[1, [100, 200, 400, 500]], [100, [300]], [200, [201]]]);
  const readings = new Map<number, ProcReading>([
    [100, proc({ cwd: "/repo", memKB: 300_000, cpuNs: 1e9, name: "bun" })],
    [200, proc({ cwd: "/wt/a", memKB: 46_080, cpuNs: 2e9, diskReadBytes: 0, diskWriteBytes: 0, name: "bun" })],
    [201, proc({ cwd: "/tmp", memKB: 10_240, cpuNs: 0, diskReadBytes: 0, diskWriteBytes: 0, name: "sh" })],
    [300, proc({ cwd: "/wt/b/client", memKB: 1_024_000, cpuNs: 5e9, diskReadBytes: 1 << 20, diskWriteBytes: 0, name: "tsc" })],
    [400, proc({ cwd: "/home", memKB: 99_999, name: "zsh" })],
    [500, proc({ cwd: "/wt/orphan", memKB: 5_000, name: "node" })],
  ]);
  const reads: number[] = [];
  const sampler = createCardResourceSampler({
    table: async () => table,
    reader: { platform: "linux", read: (pid) => { reads.push(pid); clockMs += 0.01; return readings.get(pid) ?? proc({}); } },
    worktrees: () => [{ absPath: "/wt/a", taskId: "A" }, { absPath: "/wt/b", taskId: "B" }, { absPath: "/wt/orphan", taskId: null }],
    net: async () => ({ rxBytes: 1_000_000 + t * 100, txBytes: 2_000_000 + t * 50 }),
    now: () => t,
    clock: () => clockMs,
    everyMs: 10_000,
    selfPid: 100,
  });
  return { sampler, readings, reads, advance: (ms: number) => { t += ms; } };
}

describe("one machine-wide sample", () => {
  test("a card without any check has a tree: its turn host and what that host started", async () => {
    const h = harness();
    const r = await h.sampler.sample();
    const a = r.cards.find((c) => c.taskId === "A")!;
    expect(a.procs).toBe(2);
    expect(a.memMB).toBe(55);
    expect(a.top[0]).toEqual({ pid: 200, name: "bun", memMB: 45 });
    // The server is never a card's, and neither are its children by ancestry alone.
    expect(r.cards.find((c) => c.taskId === "B")!.procs).toBe(1);
    expect(r.cards.map((c) => c.taskId).sort()).toEqual(["A", "B"]);
    expect(h.reads).not.toContain(100);
  });

  test("CPU and disk are rates between two samples, network is the machine's", async () => {
    const h = harness();
    const first = await h.sampler.sample();
    expect(first.cards.every((c) => c.cpuPct === 0 && c.diskReadKBs === 0)).toBe(true);
    expect(first.net).toBeNull();
    h.advance(10_000);
    h.readings.set(300, proc({ cwd: "/wt/b/client", memKB: 1_024_000, cpuNs: 5e9 + 15e9, diskReadBytes: (1 << 20) + 10 * (1 << 20), diskWriteBytes: 0, name: "tsc" }));
    const second = await h.sampler.sample();
    const b = second.cards.find((c) => c.taskId === "B")!;
    expect(b.cpuPct).toBe(150);
    expect(b.diskReadKBs).toBe(1024);
    expect(second.net).toEqual({ rxKBs: 98, txKBs: 49 });
  });

  test("the sample declares its own cost", async () => {
    const h = harness();
    const r = await h.sampler.sample();
    expect(r.cost.pidsRead).toBe(6);
    expect(r.cost.lastMs).toBeCloseTo(0.1, 5);
    expect(r.cost.everyMs).toBe(10_000);
    expect(r.cost.platform).toBe("linux");
    expect(h.sampler.latest()).toBe(r);
  });

  test("no worktree with a card: nothing is read", async () => {
    const reads: number[] = [];
    const s = createCardResourceSampler({
      table: async () => new Map([[1, [2, 3]]]),
      reader: { platform: "linux", read: (pid) => { reads.push(pid); return proc({}); } },
      worktrees: () => [],
      net: async () => null,
    });
    const r = await s.sample();
    expect(reads).toEqual([]);
    expect(r.cards).toEqual([]);
  });
});
