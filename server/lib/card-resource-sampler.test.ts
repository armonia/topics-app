/** @covers MACHINE-40 */
import { describe, expect, test } from "bun:test";
import { parseNetDev, parseProcIo, parseProcStatCpuSeconds, readRawUsage, sampleCardUsage, samplerCost, usageBetween, _resetCardUsage } from "./card-resource-sampler";

describe("card resource sampler", () => {
  test("cpu seconds read past a comm that holds spaces and parentheses", () => {
    const stat = "42 (we ird) x) S 1 42 42 0 -1 4194304 100 0 0 0 150 50 0 0 20 0 1 0 100 1000 100";
    expect(parseProcStatCpuSeconds(stat)).toBe(2);
  });
  test("io and net parsers", () => {
    expect(parseProcIo("rchar: 1\nread_bytes: 2048\nwrite_bytes: 4096\n")).toEqual({ read: 2048, write: 4096 });
    expect(parseProcIo("nothing")).toBeNull();
    const net = "Inter-|   Receive\n face |bytes\n    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n  eth0: 1000 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0\n";
    expect(parseNetDev(net)).toEqual({ rx: 1000, tx: 500 });
  });
  test("rates clamp a vanished pid to zero and keep unknown as null", () => {
    const u = usageBetween({ cpuSeconds: 1, diskReadBytes: 0, diskWriteBytes: 4096 }, { cpuSeconds: 2, diskReadBytes: 2048, diskWriteBytes: 0 }, 2);
    expect(u).toEqual({ cpuPct: 50, diskReadKBs: 1, diskWriteKBs: 0 });
    expect(usageBetween({ cpuSeconds: null, diskReadBytes: null, diskWriteBytes: null }, { cpuSeconds: 1, diskReadBytes: 1, diskWriteBytes: 1 }, 1).cpuPct).toBeNull();
  });
  test("other platforms are not measured, not zero", () => {
    expect(readRawUsage([process.pid], "darwin").cpuSeconds).toBeNull();
  });
  test.skipIf(process.platform !== "linux")("a live tree gives a rate on the second sample and declares its cost", async () => {
    _resetCardUsage();
    const t = Date.now();
    expect(await sampleCardUsage("t1", process.pid, t)).toBeNull();
    let x = 0; const end = Date.now() + 120; while (Date.now() < end) x += Math.sqrt(x + 1);
    const u = await sampleCardUsage("t1", process.pid, t + 1000);
    expect(u?.cpuPct).toBeGreaterThan(0);
    expect(samplerCost().samples).toBe(2);
    expect(samplerCost().meanMs).toBeGreaterThan(0);
  });
});
