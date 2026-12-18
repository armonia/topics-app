/**
 * The macOS memory-pressure gate: swap (backed by free pages or the kernel
 * level), compressor and kernel level close admissions; off macOS nothing.
 *
 * @covers KANBAN-MAC-PRESSURE-01
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS,
  macMemoryPressureFromSamples,
  macMemoryPressureVerdict,
  parsePressureLevel,
  type MacMemoryPressureReading,
} from "./mac-memory-pressure-gate";
import { createDispatchResourceBlock } from "./dispatch-resource-block";
import { probeVm } from "./dispatch-capacity";
import type { HeldMemory, MemSample } from "./mem-signal";

const GiB = 1024 ** 3;
const PAGE = 16384;
const RAM_32 = 32 * GiB;
const pagesOf = (gib: number) => Math.round((gib * GiB) / PAGE);

/** A quiet 32 GB Mac: 1 GB of 6 in swap, 3 GB compressed, 4 GB free, kernel level normal. */
const calm: MacMemoryPressureReading = {
  platform: "darwin",
  swapUsedMB: 1024,
  swapTotalMB: 6144,
  compressorPages: pagesOf(3),
  pageSize: PAGE,
  totalRamBytes: RAM_32,
  pressureLevel: 1,
  freeMB: 4096,
};

/** The 18/12/2026 16:40 swap reading: 4.7 of 6 GB used, 110 MB free. */
const swap1640 = { swapUsedMB: 4.7 * 1024, swapTotalMB: 6 * 1024, freeMB: 110 };

describe("the macOS pressure gate on fake readings", () => {
  test("(a) swap 4.7/6 GB with 110 MB free: closed, cause swap", () => {
    // The 18/12/2026 16:40 reading, with the other two signs kept quiet so
    // that only the swap check can close it: drop that check and this goes red.
    const v = macMemoryPressureVerdict({ ...calm, ...swap1640 });
    expect(v?.cause).toBe("swap");
    expect(v?.reason).toContain("swap");
    expect(v?.reason).toContain("4,7 GB");
    expect(v?.reason).toContain("110 MB liberi");
  });

  test("high swap on a machine with room is old debt: open (the same Mac at 17:06, level 1)", () => {
    // 2500.5/4096 MB = 61%, kernel level 1, plenty free: macOS had not given
    // the swap back and nothing was short. The share alone would hold the queue.
    expect(macMemoryPressureVerdict({ ...calm, swapUsedMB: 2500.5, swapTotalMB: 4096, freeMB: 4096 })).toBeNull();
    // Free pages unreadable (an older sample): swap needs the kernel's word.
    expect(macMemoryPressureVerdict({ ...calm, ...swap1640, freeMB: null })).toBeNull();
  });

  test("high swap with the kernel at warn closes as swap even with free pages", () => {
    const v = macMemoryPressureVerdict({ ...calm, swapUsedMB: 2500.5, swapTotalMB: 4096, pressureLevel: 2 });
    expect(v?.cause).toBe("swap");
    expect(v?.reason).toContain("livello 2");
  });

  test("(a) through the resource floor: 110 MB held, swap high, the floor speaks of swap and grants no first-card exemption", () => {
    const held: HeldMemory = { measurable: true, latestGB: 0.11, heldGB: 0.11, coveredMs: 130_000 };
    const floor = createDispatchResourceBlock({
      worktreesPath: () => "/tmp",
      readFreeGB: () => 500,
      heldMemory: () => held,
      isCliRuntime: () => true,
      memoryPressure: () => macMemoryPressureVerdict({ ...calm, ...swap1640 }),
    });
    const v = floor({ cardGB: 0.4, reservedGB: 0, reservedCards: 0, spendingHere: false, ourWorkRunning: false });
    expect(v.kind).toBe("memory_pressure");
    expect(v.memoryPressure).toBe("swap");
    expect(v.memoryFirstCardExempt).toBe(false);
    expect(v.reason).toContain("swap");
  });

  test("(b) 8.5 GB compressed of 32: closed, cause compressor", () => {
    const v = macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(8.5) });
    expect(v?.cause).toBe("compressor");
    expect(v?.reason).toContain("8,5 GB");
  });

  test("the ordinary compression of this Mac (19-25%, 24.5% at 17:06) stays open", () => {
    // 514887 pages of 16 KB on 32 GB, read on the Mac at 17:06 with level 1.
    expect(macMemoryPressureVerdict({ ...calm, compressorPages: 514887 })).toBeNull();
    expect(macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(0.25 * 32) })).toBeNull();
  });

  test("the whole 17:06 reading of the calm Mac: open", () => {
    expect(macMemoryPressureVerdict({
      ...calm, swapUsedMB: 2500.5, swapTotalMB: 4096, compressorPages: 514887, pressureLevel: 1,
    })).toBeNull();
  });

  test("(c) kernel pressure level 2: closed, cause pressure", () => {
    expect(macMemoryPressureVerdict({ ...calm, pressureLevel: 2 })?.cause).toBe("pressure");
    expect(macMemoryPressureVerdict({ ...calm, pressureLevel: 4 })?.reason).toContain("critical");
  });

  test("(d) an idle Mac: open", () => {
    expect(macMemoryPressureVerdict(calm)).toBeNull();
    const floor = createDispatchResourceBlock({
      worktreesPath: () => "/tmp",
      readFreeGB: () => 500,
      heldMemory: () => ({ measurable: true, latestGB: 20, heldGB: 20, coveredMs: 130_000 }),
      isCliRuntime: () => true,
      memoryPressure: () => macMemoryPressureVerdict(calm),
    });
    expect(floor({ cardGB: 0.4, reservedGB: 0, reservedCards: 0, spendingHere: false, ourWorkRunning: false }).reason).toBeNull();
  });

  test("off macOS nothing changes, whatever the readings", () => {
    expect(macMemoryPressureVerdict({ ...calm, platform: "linux", swapUsedMB: 5900, pressureLevel: 4, compressorPages: pagesOf(20) })).toBeNull();
  });

  test("thresholds come from the settings: raised, the same reading is open", () => {
    const r = { ...calm, ...swap1640 };
    expect(macMemoryPressureVerdict(r, { ...DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS, swapPct: 90 })).toBeNull();
    expect(macMemoryPressureVerdict(r, { ...DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS, swapFreeMB: 100 })).toBeNull();
    expect(macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(7) }, { ...DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS, compressorPct: 20 })?.cause).toBe("compressor");
    expect(macMemoryPressureVerdict({ ...calm, pressureLevel: 2 }, { ...DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS, pressureLevel: 4 })).toBeNull();
  });

  test("a full disk still speaks first", () => {
    const floor = createDispatchResourceBlock({
      worktreesPath: () => "/tmp",
      readFreeGB: () => 1,
      heldMemory: () => ({ measurable: true, latestGB: 20, heldGB: 20, coveredMs: 130_000 }),
      isCliRuntime: () => true,
      memoryPressure: () => macMemoryPressureVerdict({ ...calm, pressureLevel: 4 }),
    });
    expect(floor({ cardGB: 0.4, reservedGB: 0, reservedCards: 0, spendingHere: false, ourWorkRunning: true }).kind).toBe("disk");
  });
});

describe("the gate on the memory signal", () => {
  const sample = (at: number, extra: Partial<MemSample> = {}): MemSample => ({
    at, availGB: 0.11, swapins: 0, compressorPages: pagesOf(3), pageSize: PAGE,
    swapUsedMB: 4.7 * 1024, swapTotalMB: 6 * 1024, pressureLevel: 1, freeMB: 110, load1: 2, ...extra,
  });

  test("reads the newest sample while it is fresh, and stays open on a stale one", () => {
    const now = 1_000_000;
    expect(macMemoryPressureFromSamples([sample(now - 5_000)], now, "darwin", RAM_32)?.cause).toBe("swap");
    expect(macMemoryPressureFromSamples([sample(now - 60_000)], now, "darwin", RAM_32)).toBeNull();
    expect(macMemoryPressureFromSamples([], now, "darwin", RAM_32)).toBeNull();
  });

  test("a sample parked by an older server, without pressure level and free pages, still judges the compressor", () => {
    const now = 1_000_000;
    const old = sample(now - 1_000, { swapUsedMB: 100, compressorPages: pagesOf(8.5) });
    delete (old as Partial<MemSample>).pressureLevel;
    delete (old as Partial<MemSample>).freeMB;
    expect(macMemoryPressureFromSamples([old], now, "darwin", RAM_32)?.cause).toBe("compressor");
    // High swap with nothing to back it: open, not a guess.
    const oldSwap = sample(now - 1_000);
    delete (oldSwap as Partial<MemSample>).pressureLevel;
    delete (oldSwap as Partial<MemSample>).freeMB;
    expect(macMemoryPressureFromSamples([oldSwap], now, "darwin", RAM_32)).toBeNull();
  });

  test("the probe reads the kernel level by absolute path, and the free pages", async () => {
    const got = await probeVm(async (argv) => {
      if (argv[0] === "/usr/bin/vm_stat") return "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               7040.\nPages occupied by compressor: 1000.";
      if (argv.includes("kern.memorystatus_vm_pressure_level")) return "2\n";
      return "total = 6144.00M  used = 4812.80M  free = 1331.20M  (encrypted)";
    }, "darwin");
    expect(got!.pressureLevel).toBe(2);
    expect(got!.freeMB).toBe(110);
    expect(parsePressureLevel("garbage")).toBeNull();
  });
});
