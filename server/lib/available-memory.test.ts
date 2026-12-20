/**
 * @covers KANBAN-132
 * @covers MACHINE-34
 */
import { describe, expect, it } from "bun:test";
import { parseLinuxMemory, parseVmStat, readAvailableMemoryMb } from "./available-memory";

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               12000.
Pages active:                            900000.
Pages inactive:                          300000.
Pages speculative:                         4000.
Pages purgeable:                          10000.
`;

/** A procfs holding only /proc/meminfo: no cgroup v2, the host alone. */
const meminfoOnly = (text: string) => (path: string) => (path === "/proc/meminfo" ? text : null);

describe("available memory per platform", () => {
  it("macOS: free + inactive + speculative + purgeable pages, not the near-zero free list", () => {
    // (12000 + 300000 + 4000 + 10000) * 16384 / 1 MiB = 5093 MB
    expect(parseVmStat(VM_STAT)).toBe(5093);
    expect(readAvailableMemoryMb({ platform: "darwin", read: () => null, readVmStat: () => VM_STAT })).toBe(5093);
  });
  it("linux: MemAvailable", () => {
    expect(parseLinuxMemory("MemTotal: 32000000 kB\nMemAvailable:    8388608 kB\n")).toBe(8192);
    expect(readAvailableMemoryMb({ platform: "linux", read: meminfoOnly("MemAvailable: 2097152 kB\n"), readVmStat: () => null })).toBe(2048);
  });
  it("windows: os.freemem(), the available physical memory (MACHINE-34)", () => {
    expect(readAvailableMemoryMb({ platform: "win32", read: () => null, readVmStat: () => null, readFreeBytes: () => 12 * 1024 * 1024 * 1024 })).toBe(12288);
    expect(readAvailableMemoryMb({ platform: "win32", read: () => null, readVmStat: () => null, readFreeBytes: () => 0 })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "win32", read: () => null, readVmStat: () => null, readFreeBytes: () => { throw new Error("no freemem"); } })).toBeNull();
  });
  it("no reliable figure: null, never zero", () => {
    expect(readAvailableMemoryMb({ platform: "darwin", read: () => null, readVmStat: () => "garbage" })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "darwin", read: () => null, readVmStat: () => { throw new Error("no vm_stat"); } })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "win32", read: () => null, readVmStat: () => null })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "linux", read: meminfoOnly("MemTotal: 1 kB\n"), readVmStat: () => null })).toBeNull();
  });
});

describe("a Linux node reports the room of its own cgroup (MACHINE-25)", () => {
  const GiB = 1024 ** 3;
  const svc = "/sys/fs/cgroup/system.slice/topics.service";
  // The server measured: MemoryHigh=12G at its ceiling while the host said 23.4 GB available.
  const files: Record<string, string> = {
    "/proc/meminfo": `MemTotal: 32000000 kB\nMemAvailable: ${Math.round(23.4e9 / 1024)} kB\n`,
    "/proc/self/cgroup": "0::/system.slice/topics.service\n",
    "/proc/self/mountinfo": "35 24 0:30 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime shared:9 - cgroup2 cgroup2 rw,nsdelegate\n",
    [`${svc}/memory.high`]: `${12 * GiB}\n`,
    [`${svc}/memory.max`]: "max\n",
    [`${svc}/memory.current`]: `${12 * GiB - 512 * 1024 ** 2}\n`,
    [`${svc}/memory.stat`]: `inactive_file ${256 * 1024 ** 2}\n`,
  };

  it("a roomy host with the service at its MemoryHigh reports the cgroup's headroom, not the host's", () => {
    // 512 MiB under the ceiling plus 256 MiB of reclaimable page cache.
    expect(readAvailableMemoryMb({ platform: "linux", read: (p) => files[p] ?? null, readVmStat: () => null })).toBe(768);
  });

  it("macOS reports exactly as before and reads no procfs", () => {
    const neverRead = () => { throw new Error("macOS must not read procfs"); };
    expect(readAvailableMemoryMb({ platform: "darwin", read: neverRead, readVmStat: () => VM_STAT })).toBe(5093);
  });
});

describe("readAvailableMemoryMbOffLoop", () => {
  it("on a platform without vm_stat it answers like the synchronous reading", async () => {
    const { readAvailableMemoryMbOffLoop, readAvailableMemoryMb } = await import("./available-memory");
    if (process.platform === "darwin") return;
    // Memory moves between the two readings: compare within a small tolerance, not exactly.
    const off = await readAvailableMemoryMbOffLoop();
    const sync = readAvailableMemoryMb();
    expect(off === null).toBe(sync === null);
    if (off !== null && sync !== null) expect(Math.abs(off - sync)).toBeLessThanOrEqual(64);
  });
});
