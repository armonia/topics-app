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
import { NODE_READING_MAX_AGE_MS, effectiveSlots, overflowMachinesFrom } from "../services/dispatch-overflow";
import { memoryBrakeHolds, releaseDecision, serverChecksMemoryFloor } from "../services/review-checks-brakes";
import { createLocalMemSignal } from "./dispatch-prep";

const GB = 1e9;
const meminfo = (availableBytes: number) => [
  "MemTotal:       32000000 kB",
  "MemFree:          100000 kB",
  `MemAvailable:   ${Math.round(availableBytes / 1024)} kB`,
  "SwapTotal:       8388604 kB",
  "SwapFree:        2097152 kB",
].join("\n");

/** A fake procfs + cgroupfs: absent paths read as `null`, as an unreadable file does. */
const fakeFs = (files: Record<string, string>) => (path: string): string | null => files[path] ?? null;

/** The cgroup v2 tree of a systemd service, mounted where the fixture says (the code reads it from mountinfo). */
function cgroupTree(service: { high: string; max: string; current: number; inactiveFile: number }, slice: { high: string; max: string; current: number } = { high: "max", max: "max", current: 0 }) {
  const svc = "/sys/fs/cgroup/system.slice/topics.service";
  const sl = "/sys/fs/cgroup/system.slice";
  return {
    "/proc/self/cgroup": "0::/system.slice/topics.service\n",
    "/proc/self/mountinfo": "24 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n35 24 0:30 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime shared:9 - cgroup2 cgroup2 rw,nsdelegate\n",
    [`${svc}/memory.high`]: `${service.high}\n`,
    [`${svc}/memory.max`]: `${service.max}\n`,
    [`${svc}/memory.current`]: `${service.current}\n`,
    [`${svc}/memory.stat`]: `anon 11000000000\nfile 900000000\nactive_file 700000000\ninactive_file ${service.inactiveFile}\n`,
    [`${sl}/memory.high`]: `${slice.high}\n`,
    [`${sl}/memory.max`]: `${slice.max}\n`,
    [`${sl}/memory.current`]: `${slice.current}\n`,
    [`${sl}/memory.stat`]: "inactive_file 0\n",
  };
}

const noCommand = async () => { throw new Error("the Linux probe must not spawn a command"); };
/** Fills the boot's own 2-minute window on a given platform and file tree. */
async function bootWindow(platform: NodeJS.Platform, files: Record<string, string>) {
  let t = 1_000_000;
  const signal = createLocalMemSignal({ platform, runCommand: noCommand, read: fakeFs(files), now: () => t });
  for (let i = 0; i < 14; i++) { t += 10_000; await signal.sample(); }
  return signal;
}
const working = { cardGB: 1, reservedGB: 0, reservedCards: 1, spendingHere: true, ourWorkRunning: true };
const nativeVerdict = (held: ReturnType<Awaited<ReturnType<typeof bootWindow>>["held"]>) =>
  dispatchResourceVerdict("/w", () => 999, () => held, false, working);

describe("the primary on a Linux server measures its own memory, through the boot's window", () => {
  test("the window over /proc/meminfo is measurable and holds a card under the floor", async () => {
    const signal = await bootWindow("linux", { "/proc/meminfo": meminfo(0.5 * GB) });
    const held = signal.held();
    expect(held.measurable).toBe(true);
    expect(held.heldGB).toBeCloseTo(0.5, 2);
    expect(nativeVerdict(held).kind).toBe("memory");
  });

  test("plenty of memory on the server lets the card through", async () => {
    const signal = await bootWindow("linux", { "/proc/meminfo": meminfo(64 * GB) });
    expect(nativeVerdict(signal.held()).reason).toBeNull();
  });

  test("an unreadable procfs is 'no reading', never 'free'", async () => {
    const signal = createLocalMemSignal({ platform: "linux", runCommand: noCommand, read: fakeFs({}), now: () => 1_000_000 });
    await signal.sample();
    expect(signal.held()).toMatchObject({ measurable: true, latestGB: null });
  });

  test("the boot's window measures what it can and nothing else: Windows stays not measurable", async () => {
    // Paired with the Linux tests above, this fails on ANY host if the boot goes
    // back to `process.platform === "darwin"`: on a Mac it would call Windows
    // measurable, on a Linux host it would call Linux not measurable.
    const signal = createLocalMemSignal({ platform: "win32", runCommand: noCommand, read: fakeFs({}), now: () => 1_000_000 });
    expect(signal.held().measurable).toBe(false);
  });

  test("the synchronous fallback reads procfs too, with no fork", () => {
    const vmStat = () => { throw new Error("no vm_stat on Linux"); };
    expect(availableMemGB(vmStat, "linux", fakeFs({ "/proc/meminfo": meminfo(2 * GB) }))).toBeCloseTo(2, 2);
  });
});

describe("on Linux the memory is the room of Topics' own cgroup, not only the host's", () => {
  // The server, measured: Topics in a systemd service with MemoryHigh=12G at its
  // ceiling (peak 12.9 GB, 6.1 GB of swap) while the host said 23.4 GB available.
  const atCeiling = { ...cgroupTree({ high: String(12 * 1024 ** 3), max: "max", current: 12.9 * GB, inactiveFile: 0.2 * GB }), "/proc/meminfo": meminfo(23.4 * GB) };

  test("a roomy host with the service at its MemoryHigh closes the floor", async () => {
    const held = (await bootWindow("linux", atCeiling)).held();
    expect(held.heldGB!).toBeLessThan(0.5);
    expect(nativeVerdict(held).kind).toBe("memory");
  });

  test("the reclaimable page cache counts as room, as the kernel counts it", () => {
    const files = { ...cgroupTree({ high: String(12 * GB), max: "max", current: 10 * GB, inactiveFile: 1.5 * GB }), "/proc/meminfo": meminfo(23.4 * GB) };
    expect(availableMemGB(() => null, "linux", fakeFs(files))).toBeCloseTo(3.5, 1);
  });

  test("the lower of memory.high and memory.max binds, and an ancestor slice binds too", () => {
    const max = { ...cgroupTree({ high: "max", max: String(8 * GB), current: 5 * GB, inactiveFile: 0 }), "/proc/meminfo": meminfo(23.4 * GB) };
    expect(availableMemGB(() => null, "linux", fakeFs(max))).toBeCloseTo(3, 1);
    const slice = { ...cgroupTree({ high: "max", max: "max", current: 5 * GB, inactiveFile: 0 }, { high: String(16 * GB), max: "max", current: 15 * GB }), "/proc/meminfo": meminfo(23.4 * GB) };
    expect(availableMemGB(() => null, "linux", fakeFs(slice))).toBeCloseTo(1, 1);
  });

  test("no limit anywhere, or no cgroup v2, reads the host alone, as before", () => {
    const unlimited = { ...cgroupTree({ high: "max", max: "max", current: 12.9 * GB, inactiveFile: 0 }), "/proc/meminfo": meminfo(23.4 * GB) };
    expect(availableMemGB(() => null, "linux", fakeFs(unlimited))).toBeCloseTo(23.4, 1);
    expect(availableMemGB(() => null, "linux", fakeFs({ "/proc/meminfo": meminfo(23.4 * GB) }))).toBeCloseTo(23.4, 1);
  });

  test("a tight host still wins over a roomy cgroup", () => {
    const files = { ...cgroupTree({ high: String(12 * GB), max: "max", current: 1 * GB, inactiveFile: 0 }), "/proc/meminfo": meminfo(4 * GB) };
    expect(availableMemGB(() => null, "linux", fakeFs(files))).toBeCloseTo(4, 1);
  });
});

describe("the check brakes stay as on main off macOS (an F1 decision, not T21)", () => {
  test("on Linux a full, low window holds the cards but releases the checks at once", async () => {
    const signal = await bootWindow("linux", { "/proc/meminfo": meminfo(1 * GB) });
    expect(nativeVerdict(signal.held()).kind).toBe("memory");
    const floor = (platform: NodeJS.Platform, loadPerCore: number) => serverChecksMemoryFloor({
      held: () => signal.held(), swap: () => signal.swap(), floorGB: () => 3, loadPerCore: () => loadPerCore, uptimeSec: () => 3_600, platform,
    });
    const decide = (platform: NodeJS.Platform) => {
      const f = floor(platform, 3);
      return releaseDecision({
        held: f.held(), swap: f.swap(), floorGB: f.floorGB(), loadPerCore: f.loadPerCore!(), otherRoundRelease: null,
        now: 1_000_000, spent: { calmFloor: 0, load: 0, other: 0 }, maxWaitMs: 30 * 60_000,
      });
    };
    // The waiter in front of every check: on Linux it releases at once, as on main.
    expect(decide("linux")).toMatchObject({ release: true, anyway: false });
    // The same window on a Mac holds: the separation is by platform, not a brake turned off.
    expect(decide("darwin")).toMatchObject({ release: false });
    // The scheduled review's one-shot brake: the memory reason stays off on Linux.
    expect(memoryBrakeHolds(floor("linux", 0))).toBe(false);
    expect(memoryBrakeHolds(floor("darwin", 0))).toBe(true);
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
    }, "darwin", neverReadMeminfo);
    expect(asked.sort()).toEqual(["/usr/bin/vm_stat", "/usr/sbin/sysctl", "/usr/sbin/sysctl"]);
    expect(sample).toMatchObject({ swapins: 9123456, compressorPages: 476226, pageSize: 16384, swapTotalMB: 16384 });
    expect(localMemoryMeasurable("darwin")).toBe(true);
  });
});

describe("the swap brake calibrated on the Mac stays silent on Linux", () => {
  test("memory falling hard on a server with 6 GB of swap in use does not read as a swap storm", async () => {
    // The fixture carries SwapTotal 8 GB and SwapFree 2 GB: the swap is there and
    // full, and still the Mac-calibrated verdict must not judge it.
    let t = 1_000_000;
    let available = 30 * GB;
    const signal = createLocalMemSignal({ platform: "linux", runCommand: noCommand, read: (path) => (path === "/proc/meminfo" ? meminfo(available) : null), now: () => t });
    for (let i = 0; i < 30; i++) { t += 10_000; available -= 1 * GB; await signal.sample(); }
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
