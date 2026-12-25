/** @covers TURN-CEILING-02 */
import { describe, expect, test } from "bun:test";
import { createReapedByPid, createReapedCpu, readChildCpuSeconds } from "./reaped-children-cpu";

const row = (pid: number, ppid: number, cpuSeconds = 0) => ({ pid, ppid, command: `p${pid}`, cpuSeconds });

describe("the CPU of processes already gone", () => {
  test("children born and reaped between two readings show on the parent", () => {
    let kids = 1;
    const reaped = createReapedCpu(() => kids);
    const ours = new Set([10]);
    expect(reaped([row(10, 1)], ours)).toBe(0);
    kids = 8;
    expect(reaped([row(10, 1)], ours)).toBe(7);
  });

  test("a child seen alive before is not counted twice", () => {
    const kids = new Map([[10, 0], [11, 0]]);
    const reaped = createReapedCpu((pid) => kids.get(pid) ?? null);
    const ours = new Set([10, 11]);
    reaped([row(10, 1), row(11, 10, 3)], ours);
    // 11 ran up to 5 s and was reaped: 3 were already counted while it was alive.
    kids.set(10, 5);
    expect(reaped([row(10, 1)], ours)).toBe(2);
  });

  test("a process born and gone before its counters were read is not collected twice, in either order", () => {
    const counters = new Map<number, number>([[100, 0]]);
    const reader = createReapedByPid((pid) => counters.get(pid) ?? null, (pid) => pid !== 100);
    const parent = { pid: 100, ppid: 1, cpuSeconds: 0 };
    const born = { pid: 101, ppid: 100, cpuSeconds: 3 };
    reader.observe([parent]);
    // Reaped before the parent's counters were read: its 3 s are in them, and already on its own row.
    counters.set(100, 3);
    expect(reader.observe([parent, born]).get(100)).toBeUndefined();
    // Reaped after: the parent's counter only grows at the next reading.
    expect(reader.observe([parent, { ...born, pid: 102 }]).get(100)).toBeUndefined();
    counters.set(100, 7);
    expect(reader.observe([parent]).get(100)).toBe(1);
  });

  test("a process that only refuses its counters is not taken for gone", () => {
    const counters = new Map<number, number>([[100, 0]]);
    const reader = createReapedByPid((pid) => counters.get(pid) ?? null, () => false);
    const parent = { pid: 100, ppid: 1, cpuSeconds: 0 };
    reader.observe([parent]);
    counters.set(100, 2);
    expect(reader.observe([parent, { pid: 101, ppid: 100, cpuSeconds: 3 }]).get(100)).toBe(2);
  });

  test.skipIf(process.platform !== "linux")("the kernel reader sees a reaped child", async () => {
    const before = readChildCpuSeconds(process.pid)!;
    Bun.spawnSync(["sh", "-c", "i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done"]);
    expect(readChildCpuSeconds(process.pid)!).toBeGreaterThan(before);
  });
});
