/**
 * Heap census lines at footprint thresholds.
 *
 * @covers MEMGROW-02
 */
import { describe, expect, test } from "bun:test";
import { heapCensusLine, startHeapCensus, stepsCrossed, type HeapCensusStats } from "./heap-census";

const MB = 1024 * 1024;
const stats: HeapCensusStats = {
  heapSize: 1000 * MB,
  extraMemorySize: 500 * MB,
  objectCount: 42,
  protectedObjectCount: 3,
  objectTypeCounts: { Object: 10, string: 30, Function: 2 },
};

describe("heap census", () => {
  test("the line splits the footprint into JS heap, extra and native, and names the top types by count", () => {
    const line = heapCensusLine({ now: new Date("2026-12-04T00:23:29Z"), stepMB: 4096, footprintMB: 4700, stats, topTypes: 2 });
    expect(line).toContain("[heap-census] crossed=4096MB footprint=4700MB");
    expect(line).toContain("jsHeap=1000MB extra=500MB native=3200MB");
    expect(line).toContain("top=string:30,Object:10");
    expect(line).not.toContain("Function");
  });

  test("a jump past several steps marks them all, and a step is never logged twice", () => {
    expect(stepsCrossed(9000, new Set())).toEqual([1024, 2048, 4096, 8192]);
    expect(stepsCrossed(9000, new Set([1024, 2048, 4096, 8192]))).toEqual([]);
    expect(stepsCrossed(1500, new Set())).toEqual([1024]);
    expect(stepsCrossed(900, new Set())).toEqual([]);
  });

  test("the timer logs one census per crossed step, the highest of a jump", async () => {
    const lines: string[] = [];
    const footprints = [500, 9000, 9500, 17000];
    let i = 0;
    const timer = startHeapCensus({
      log: (l) => lines.push(l),
      readFootprintMB: () => footprints[Math.min(i++, footprints.length - 1)]!,
      stats: () => stats,
      tickMs: 5,
    });
    await Bun.sleep(60);
    clearInterval(timer);
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("crossed=8192MB footprint=9000MB");
    expect(lines[1]).toContain("crossed=16384MB footprint=17000MB");
  });

  test("the default reader returns real heap stats from bun:jsc", async () => {
    const lines: string[] = [];
    const timer = startHeapCensus({ log: (l) => lines.push(l), readFootprintMB: () => 2100, tickMs: 5 });
    await Bun.sleep(40);
    clearInterval(timer);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/jsHeap=\d+MB extra=\d+MB native=\d+MB objects=\d+/);
  });
});
