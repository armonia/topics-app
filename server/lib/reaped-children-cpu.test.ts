/** @covers TURN-CEILING-02 */
import { describe, expect, test } from "bun:test";
import { createReapedCpu, readChildCpuSeconds } from "./reaped-children-cpu";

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

  test.skipIf(process.platform !== "linux")("the kernel reader sees a reaped child", async () => {
    const before = readChildCpuSeconds(process.pid)!;
    Bun.spawnSync(["sh", "-c", "i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done"]);
    expect(readChildCpuSeconds(process.pid)!).toBeGreaterThan(before);
  });
});
