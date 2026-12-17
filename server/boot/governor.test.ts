/**
 * MACHINE-25: the governor measures the machine it runs on, and every other
 * machine's load comes from that machine's own resource report.
 *
 * The primary may live on a Linux server with the desktop as a node. The local
 * reading must then describe the server (it used to be "not measurable" off
 * macOS, so no memory floor ever held a card there), and the desktop's load
 * must come from its report, so a powered-off desktop adds no seat.
 *
 * @covers MACHINE-25
 */
import { describe, expect, test } from "bun:test";
import { availableMemGB, dispatchResourceVerdict, localMemoryMeasurable, probeVm } from "../services/dispatch-capacity";
import { createMemSignal } from "../services/mem-signal";
import { NODE_READING_MAX_AGE_MS, effectiveSlots, overflowMachinesFrom } from "../services/dispatch-overflow";

const meminfo = (availableKb: number) => `MemTotal:       16000000 kB\nMemFree:          100000 kB\nMemAvailable:   ${availableKb} kB\n`;
const noCommand = async () => { throw new Error("the Linux probe must not spawn a command"); };

/** The memory window as the boot wires it (`dispatch-prep.ts`), on a given platform. */
function localMemSignal(platform: NodeJS.Platform, readMeminfo: () => Promise<string | null>, now: () => number) {
  return createMemSignal({
    probe: () => probeVm(noCommand, platform, readMeminfo),
    measurable: localMemoryMeasurable(platform),
    now,
  });
}

describe("the primary on a Linux server measures its own memory", () => {
  test("the window over /proc/meminfo is measurable and holds a card under the floor", async () => {
    let t = 1_000_000;
    const signal = localMemSignal("linux", async () => meminfo(512 * 1024), () => t);
    for (let i = 0; i < 14; i++) { t += 10_000; await signal.sample(); }
    const held = signal.held();
    expect(held.measurable).toBe(true);
    expect(held.latestGB).toBeCloseTo(0.537, 3);
    expect(held.heldGB).toBeCloseTo(0.537, 3);
    const working = { cardGB: 1, reservedGB: 0, reservedCards: 1, spendingHere: true, ourWorkRunning: true };
    const verdict = dispatchResourceVerdict("/w", () => 999, () => held, true, working);
    expect(verdict.kind).toBe("memory");
  });

  test("plenty of memory on the server lets the card through", async () => {
    let t = 1_000_000;
    const signal = localMemSignal("linux", async () => meminfo(64 * 1024 * 1024), () => t);
    for (let i = 0; i < 14; i++) { t += 10_000; await signal.sample(); }
    const working = { cardGB: 1, reservedGB: 0, reservedCards: 1, spendingHere: true, ourWorkRunning: true };
    expect(dispatchResourceVerdict("/w", () => 999, () => signal.held(), true, working).reason).toBeNull();
  });

  test("an unreadable procfs is 'no reading', never 'free'", async () => {
    const signal = localMemSignal("linux", async () => null, () => 1_000_000);
    await signal.sample();
    expect(signal.held()).toMatchObject({ measurable: true, latestGB: null });
  });

  test("the synchronous fallback reads procfs too, with no fork", () => {
    const vmStat = () => { throw new Error("no vm_stat on Linux"); };
    expect(availableMemGB(vmStat, "linux", () => meminfo(2 * 1024 * 1024))).toBeCloseTo(2.147, 3);
  });
});

describe("macOS keeps reading vm_stat exactly as before", () => {
  const vmStat = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                                65536.",
    "Pages speculative:                         65536.",
    "Pages purgeable:                           65536.",
    "File-backed pages:                         65536.",
    "Swapins:                                 9123456.",
    "Pages occupied by compressor:             476226.",
  ].join("\n");
  const neverReadMeminfo = () => { throw new Error("macOS must never read /proc/meminfo"); };

  test("the synchronous reading is vm_stat's sum, procfs untouched", () => {
    expect(availableMemGB(() => vmStat, "darwin", neverReadMeminfo)).toBeCloseTo(4.295, 3);
  });

  test("the window probe still runs vm_stat and sysctl and keeps the swap fields", async () => {
    const asked: string[] = [];
    const sample = await probeVm(async (argv) => {
      asked.push(argv[0]!);
      return argv[0] === "/usr/bin/vm_stat" ? vmStat : "total = 16384.00M  used = 2048.00M  free = 14336.00M  (encrypted)";
    }, "darwin", async () => neverReadMeminfo());
    expect(asked.sort()).toEqual(["/usr/bin/vm_stat", "/usr/sbin/sysctl"]);
    expect(sample).toMatchObject({ swapins: 9123456, compressorPages: 476226, pageSize: 16384, swapTotalMB: 16384 });
    expect(localMemoryMeasurable("darwin")).toBe(true);
  });
});

describe("the swap brake calibrated on the Mac stays silent on Linux", () => {
  test("memory falling hard on the server does not read as a swap storm", async () => {
    let t = 1_000_000;
    let availableKb = 30 * 1024 * 1024;
    const signal = localMemSignal("linux", async () => meminfo(availableKb), () => t);
    for (let i = 0; i < 30; i++) { t += 10_000; availableKb -= 1024 * 1024; await signal.sample(); }
    const swap = signal.swap();
    expect(swap.sustained).toBe(false);
    expect(swap).toMatchObject({ pagesReadBackPerS: null, debtGBPerMin: null, swapPct: null });
    expect(signal.held().measurable).toBe(true);
  });
});

describe("the desktop as a node: its load is its report, never the local reading", () => {
  const now = 50_000_000;
  const desktop = (resourcesAtMs: number, status = "online") => overflowMachinesFrom({
    rows: [{ id: "desktop", name: "desktop", baseUrl: "http://desktop.invalid:3333", status, resourceReport: true, freeMemoryMb: 32_000, cpuBusyPercent: 5, cpuClosed: false, resourcesAtMs, platform: "darwin" }],
    isCloud: () => false, cloudEnabled: false, environmentOk: null, wakeable: false,
  })[0]!;

  test("a fresh report opens seats on the node", () => {
    expect(effectiveSlots(desktop(now - 1_000), 0, now)).toBeGreaterThan(0);
  });

  test("a report older than the threshold reads as FULL: no new seat, whatever the local machine has", () => {
    expect(effectiveSlots(desktop(now - NODE_READING_MAX_AGE_MS - 1), 0, now)).toBe(0);
    expect(effectiveSlots(desktop(now - NODE_READING_MAX_AGE_MS - 1), 3, now)).toBe(3);
  });

  test("a powered-off node is offline and carries no reading to wait for", () => {
    const off = desktop(now - 3_600_000, "offline");
    expect(off.online).toBe(false);
    expect(effectiveSlots(off, 0, now)).toBe(0);
  });
});
