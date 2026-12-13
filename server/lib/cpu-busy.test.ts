/**
 * @covers MACHINE-35
 */
import { describe, expect, it } from "bun:test";
import { createCpuBusyReader, type CpuCounters } from "./cpu-busy";

function reader(seq: (CpuCounters | null)[]) {
  let i = 0;
  const slept: number[] = [];
  const read = createCpuBusyReader({ read: () => seq[Math.min(i++, seq.length - 1)] ?? null, sleep: async (ms) => { slept.push(ms); } });
  return { read, slept };
}

describe("cpu busy from the core counters, not loadavg (0 on Windows)", () => {
  it("first call takes a short window: busy delta over total delta", async () => {
    const { read, slept } = reader([{ busy: 1000, total: 4000, at: 0 }, { busy: 1740, total: 5000, at: 500 }]);
    expect(await read()).toBe(74);
    expect(slept).toEqual([500]);
  });
  it("next call uses the delta since the previous one, no wait", async () => {
    const { read, slept } = reader([{ busy: 0, total: 100, at: 0 }, { busy: 50, total: 200, at: 500 }, { busy: 70, total: 300, at: 60_000 }]);
    await read();
    expect(await read()).toBe(20);
    expect(slept).toEqual([500]);
  });
  it("no counters: null, never zero", async () => {
    expect(await reader([null]).read()).toBeNull();
  });
});
