/**
 * The macOS memory-pressure gate: swap growth, compressor with free pages
 * short, and kernel level close admissions; a still swap does not; off macOS
 * nothing.
 *
 * @covers KANBAN-MAC-PRESSURE-01
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS,
  createSwapHistory,
  macMemoryPressureFromSamples,
  macMemoryPressureVerdict,
  parsePressureLevel,
  swapGrowthMB,
  type MacMemoryPressureReading,
} from "./mac-memory-pressure-gate";
import { createDispatchResourceBlock } from "./dispatch-resource-block";
import { probeVm } from "./dispatch-capacity";
import { swapVerdict, type HeldMemory, type MemSample } from "./mem-signal";

const GiB = 1024 ** 3;
const PAGE = 16384;
const RAM_32 = 32 * GiB;
const pagesOf = (gib: number) => Math.round((gib * GiB) / PAGE);
const MIN = 60_000;

/** A quiet 32 GB Mac: 1 GB of 6 in swap and still, 3 GB compressed, 4 GB free, kernel level normal. */
const calm: MacMemoryPressureReading = {
  platform: "darwin",
  swapUsedMB: 1024,
  swapTotalMB: 6144,
  swapGrowthMB: 0,
  compressorPages: pagesOf(3),
  pageSize: PAGE,
  totalRamBytes: RAM_32,
  pressureLevel: 1,
  availMB: 4096,
};

/** The 18/12/2026 16:40 swap reading: 4.7 of 6 GB used, up from 3.5 GB ten minutes before, 110 MB free. */
const swap1640 = { swapUsedMB: 4.7 * 1024, swapTotalMB: 6 * 1024, swapGrowthMB: 1.2 * 1024, availMB: 110 };

/** The calm 17:05 reading of the same Mac: 2.4 GB free, 24.5% compressed (514887 pages), swap 61% and still, level 1. */
const calm1705: MacMemoryPressureReading = {
  ...calm, swapUsedMB: 2500.5, swapTotalMB: 4096, swapGrowthMB: 0, compressorPages: 514887, availMB: 2.4 * 1024, pressureLevel: 1,
};

describe("the macOS pressure gate on fake readings", () => {
  test("(a) swap 4.7/6 GB with 110 MB free, grown 1.2 GB: closed, cause swap", () => {
    // The 16:40 reading with the other two signs kept quiet (3 GB compressed,
    // level 1) so that only the swap check can close it: drop it and this goes red.
    const v = macMemoryPressureVerdict({ ...calm, ...swap1640 });
    expect(v?.cause).toBe("swap");
    expect(v?.reason).toContain("swap");
    expect(v?.reason).toContain("cresciuto di 1,2 GB negli ultimi 15 minuti");
    expect(v?.reason).toContain("4,7 GB su 6,0");
  });

  test("a high but still swap is old debt: open, even at 78% with 110 MB free", () => {
    expect(macMemoryPressureVerdict({ ...calm, ...swap1640, swapGrowthMB: 0 })).toBeNull();
    // No history yet (fewer than two readings): no growth to read, open.
    expect(macMemoryPressureVerdict({ ...calm, ...swap1640, swapGrowthMB: null })).toBeNull();
    // Growth at the threshold is not over it.
    expect(macMemoryPressureVerdict({ ...calm, ...swap1640, swapGrowthMB: 1024 })).toBeNull();
  });

  test("the calm 17:05 reading: open", () => {
    expect(macMemoryPressureVerdict(calm1705)).toBeNull();
  });

  test("the whole 16:40 reading (110 MB free, 26% compressed, swap 78%): closed", () => {
    const v = macMemoryPressureVerdict({ ...calm, ...swap1640, swapGrowthMB: 0, compressorPages: pagesOf(0.26 * 32) });
    expect(v?.cause).toBe("compressor");
    expect(v?.reason).toContain("110 MB disponibili");
  });

  test("(a) through the resource floor: 110 MB held, swap growing, the floor speaks of swap and grants no first-card exemption", () => {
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

  test("(b) 8.5 GB compressed of 32 with the 16:40 free pages (830 MB): closed, cause compressor", () => {
    const v = macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(8.5), availMB: 830 });
    expect(v?.cause).toBe("compressor");
    expect(v?.reason).toContain("8,5 GB");
    expect(v?.reason).toContain("830 MB disponibili");
  });

  test("the same compression with free pages to spare is this Mac's ordinary state: open", () => {
    expect(macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(8.5), availMB: 2.4 * 1024 })).toBeNull();
    // Free pages unreadable (an older sample): the compressor stays quiet.
    expect(macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(8.5), availMB: null })).toBeNull();
    // Free pages short but little compressed: open.
    expect(macMemoryPressureVerdict({ ...calm, availMB: 110 })).toBeNull();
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
    expect(macMemoryPressureVerdict({
      ...calm, platform: "linux", swapGrowthMB: 5000, pressureLevel: 4, compressorPages: pagesOf(20), availMB: 10,
    })).toBeNull();
  });

  test("thresholds come from the settings", () => {
    const t = DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS;
    expect(macMemoryPressureVerdict({ ...calm, ...swap1640 }, { ...t, swapGrowthMB: 2048 })).toBeNull();
    expect(macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(8.5), availMB: 830 }, { ...t, freeMB: 500 })).toBeNull();
    expect(macMemoryPressureVerdict({ ...calm, compressorPages: pagesOf(8.5), availMB: 830 }, { ...t, compressorPct: 30 })).toBeNull();
    expect(macMemoryPressureVerdict({ ...calm, pressureLevel: 2 }, { ...t, pressureLevel: 4 })).toBeNull();
    expect(macMemoryPressureVerdict({ ...calm, ...swap1640 }, { ...t, swapGrowthMin: 5 })?.reason).toContain("ultimi 5 minuti");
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

/**
 * vm_stat of 20/12/2026 18:40 on the 32 GB Mac, healthy: kernel level 1, swap 0.
 * Free 4300 pages = ~70 MB; speculative + purgeable + file-backed bring the
 * available total to ~8.6 GB; 7 GB sit in the compressor (21.9% of 32 GB).
 */
const VM_STAT_1840 = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                4300.
Pages active:                            700000.
Pages inactive:                          611000.
Pages speculative:                        20000.
Pages purgeable:                          30000.
File-backed pages:                       470000.
Pages occupied by compressor:            ${Math.round((7 * GiB) / PAGE)}.
Swapins:                                      0.
Swapouts:                                     0.`;

describe("the compressor check on the vm_stat of 20/12/2026 18:40", () => {
  const probe = (vm: string, level = "1\n") => probeVm(async (argv) => {
    if (argv[0] === "/usr/bin/vm_stat") return vm;
    if (argv.includes("kern.memorystatus_vm_pressure_level")) return level;
    return "total = 0.00M  used = 0.00M  free = 0.00M";
  }, "darwin");
  const verdictOf = async (vm: string, level?: string) => {
    const got = await probe(vm, level);
    const now = 1_000_000;
    return macMemoryPressureFromSamples([{ at: now - 1_000, ...got! }], now, "darwin", RAM_32);
  };

  test("healthy Mac, 70 MB free but 8.6 GB available and 22% compressed: open", async () => {
    const got = await probe(VM_STAT_1840);
    expect(got!.freeMB!).toBeLessThan(100);
    expect(got!.availGB!).toBeGreaterThan(8);
    expect(await verdictOf(VM_STAT_1840)).toBeNull();
  });

  test("the same compression with little really available memory: closed, cause compressor", async () => {
    const tight = VM_STAT_1840.replace("File-backed pages:                       470000.", "File-backed pages:                         2000.");
    const v = await verdictOf(tight);
    expect(v?.cause).toBe("compressor");
    expect(v?.reason).toContain("MB disponibili");
  });

  test("a real crisis is still caught by the kernel level, whatever the pages say", async () => {
    expect((await verdictOf(VM_STAT_1840, "2\n"))?.cause).toBe("pressure");
  });
});

/**
 * The command freezer reads the same Mac through `swapVerdict`. 20/12/2026 19:38:
 * swap 0,00M, kernel level 1, and a Bash command was frozen "con il Mac in swap".
 * The series below is a minute of the vm_stat above with the counters moving the
 * way a thrash moves them; only swap used and the kernel level change the answer.
 */
describe("the command freezer on the vm_stat of 20/12/2026 18:40", () => {
  const probe = (level: string, swapLine: string) => probeVm(async (argv) => {
    if (argv[0] === "/usr/bin/vm_stat") return VM_STAT_1840;
    if (argv.includes("kern.memorystatus_vm_pressure_level")) return level;
    return swapLine;
  }, "darwin");
  const T = 1_000_000_000;
  const minute = async (level: string, swapLine: string): Promise<MemSample[]> => {
    const got = await probe(level, swapLine);
    // Swap-in counter and compressor both climbing: the rate rules would say "sustained".
    return Array.from({ length: 13 }, (_, i) => ({
      ...got!,
      at: T + i * 5_000,
      swapins: (got!.swapins ?? 0) + i * 5_000,
      compressorPages: (got!.compressorPages ?? 0) + i * 40_000,
    }));
  };
  const EMPTY = "total = 0.00M  used = 0.00M  free = 0.00M";
  const IN_USE = "total = 6144.00M  used = 4800.00M  free = 1344.00M";

  test("healthy Mac (swap 0, level 1): the command is not frozen", async () => {
    expect(swapVerdict(await minute("1\n", EMPTY), T + 60_000).sustained).toBe(false);
  });

  test("kernel level 2: the same counters freeze, even with swap still empty", async () => {
    expect(swapVerdict(await minute("2\n", EMPTY), T + 60_000).sustained).toBe(true);
  });

  test("swap in use and read back: it freezes", async () => {
    expect(swapVerdict(await minute("1\n", IN_USE), T + 60_000).sustained).toBe(true);
  });
});

describe("swap growth", () => {
  test("newest minus the lowest in the window, null with fewer than two points", () => {
    expect(swapGrowthMB([], 15 * MIN)).toBeNull();
    expect(swapGrowthMB([{ at: 0, usedMB: 100 }], 15 * MIN)).toBeNull();
    expect(swapGrowthMB([{ at: 0, usedMB: 3000 }, { at: 5 * MIN, usedMB: 2000 }, { at: 10 * MIN, usedMB: 3500 }], 15 * MIN)).toBe(1500);
    // A point older than the window does not count.
    expect(swapGrowthMB([{ at: 0, usedMB: 1000 }, { at: 16 * MIN, usedMB: 3000 }, { at: 20 * MIN, usedMB: 3100 }], 15 * MIN)).toBe(100);
    // Shrinking swap is no growth.
    expect(swapGrowthMB([{ at: 0, usedMB: 4000 }, { at: MIN, usedMB: 3000 }], 15 * MIN)).toBe(0);
  });

  test("the history keeps readings beyond the signal's 180 s, each sample once", () => {
    const h = createSwapHistory();
    const s = (at: number, swapUsedMB: number | null) => ({ at, swapUsedMB } as MemSample);
    h.observe([s(0, 3500), s(10_000, 3510)]);
    h.observe([s(10_000, 3510), s(20_000, null), s(30_000, 3520)]);
    h.observe([s(12 * MIN, 4800)]);
    expect(h.points().map((p) => p.at)).toEqual([0, 10_000, 30_000, 12 * MIN]);
    expect(swapGrowthMB(h.points(), 15 * MIN)).toBe(1300);
    // An hour later the old readings are gone.
    h.observe([s(80 * MIN, 4800)]);
    expect(h.points().map((p) => p.at)).toEqual([80 * MIN]);
  });
});

describe("the gate on the memory signal", () => {
  const sample = (at: number, extra: Partial<MemSample> = {}): MemSample => ({
    at, availGB: 0.11, swapins: 0, compressorPages: pagesOf(3), pageSize: PAGE,
    swapUsedMB: 4.7 * 1024, swapTotalMB: 6 * 1024, pressureLevel: 1, freeMB: 110, load1: 2, ...extra,
  });

  test("swap growing over the history window closes as swap; still, it stays open", () => {
    const now = 20 * MIN;
    const h = createSwapHistory();
    // Ten minutes ago 3.5 GB: the signal's own 180 s no longer holds that sample.
    expect(macMemoryPressureFromSamples([sample(now - 10 * MIN, { swapUsedMB: 3.5 * 1024 })], now - 10 * MIN, "darwin", RAM_32, undefined, h)).toBeNull();
    expect(macMemoryPressureFromSamples([sample(now - 5_000)], now, "darwin", RAM_32, undefined, h)?.cause).toBe("swap");
    const still = createSwapHistory();
    expect(macMemoryPressureFromSamples([sample(now - 10 * MIN)], now - 10 * MIN, "darwin", RAM_32, undefined, still)).toBeNull();
    expect(macMemoryPressureFromSamples([sample(now - 5_000)], now, "darwin", RAM_32, undefined, still)).toBeNull();
  });

  test("reads the newest sample while it is fresh, and stays open on a stale one", () => {
    const now = 1_000_000;
    const kernel = (at: number) => sample(at, { pressureLevel: 2 });
    expect(macMemoryPressureFromSamples([kernel(now - 5_000)], now, "darwin", RAM_32)?.cause).toBe("pressure");
    expect(macMemoryPressureFromSamples([kernel(now - 60_000)], now, "darwin", RAM_32)).toBeNull();
    expect(macMemoryPressureFromSamples([], now, "darwin", RAM_32)).toBeNull();
  });

  test("a sample parked by an older server, without pressure level and free pages, judges swap growth only", () => {
    const now = 1_000_000;
    const old = (at: number, extra: Partial<MemSample>) => {
      const s = sample(at, { compressorPages: pagesOf(8.5), ...extra });
      delete (s as Partial<MemSample>).pressureLevel;
      delete (s as Partial<MemSample>).freeMB;
      delete (s as Partial<MemSample>).availGB;
      return s;
    };
    expect(macMemoryPressureFromSamples([old(now - 1_000, {})], now, "darwin", RAM_32)).toBeNull();
    expect(macMemoryPressureFromSamples(
      [old(now - 120_000, { swapUsedMB: 3000 }), old(now - 1_000, { swapUsedMB: 4200 })], now, "darwin", RAM_32,
    )?.cause).toBe("swap");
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
