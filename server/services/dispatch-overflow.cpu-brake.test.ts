/**
 * @covers MACHINE-35
 */
import { describe, expect, it } from "bun:test";
import { effectiveSlots, NODE_CPU_BUSY_MAX_PERCENT, type OverflowMachine } from "./dispatch-overflow";

const pc = (cpuBusyPercent?: number): OverflowMachine => ({
  id: "pc", name: "PC Windows", kind: "node", online: true, slots: 4, freeMemoryMb: 12 * 1024,
  ...(cpuBusyPercent !== undefined ? { cpuBusyPercent } : {}),
});

describe("a node is admitted on measured RAM AND measured CPU", () => {
  it("12 GiB free and CPU 74%: no new card, the running ones keep their seats", () => {
    expect(effectiveSlots(pc(74), 0)).toBe(0);
    expect(effectiveSlots(pc(74), 2)).toBe(2);
  });
  it("at the threshold exactly: closed", () => {
    expect(effectiveSlots(pc(NODE_CPU_BUSY_MAX_PERCENT), 1)).toBe(1);
  });
  it("12 GiB free and CPU 20%: admitted on its RAM, past the declared 4", () => {
    // (12288 - 4096) / 150 = 54 extra, held at the safety ceiling of 50
    expect(effectiveSlots(pc(20), 0)).toBe(50);
  });
  it("CPU not reported: the RAM alone decides, never a silent zero", () => {
    expect(effectiveSlots(pc(), 0)).toBe(50);
  });
});
