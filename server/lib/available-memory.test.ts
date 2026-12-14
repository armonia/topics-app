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

describe("available memory per platform", () => {
  it("macOS: free + inactive + speculative + purgeable pages, not the near-zero free list", () => {
    // (12000 + 300000 + 4000 + 10000) * 16384 / 1 MiB = 5093 MB
    expect(parseVmStat(VM_STAT)).toBe(5093);
    expect(readAvailableMemoryMb({ platform: "darwin", readLinuxMemory: () => null, readVmStat: () => VM_STAT })).toBe(5093);
  });
  it("linux: MemAvailable", () => {
    expect(parseLinuxMemory("MemTotal: 32000000 kB\nMemAvailable:    8388608 kB\n")).toBe(8192);
    expect(readAvailableMemoryMb({ platform: "linux", readLinuxMemory: () => "MemAvailable: 2097152 kB\n", readVmStat: () => null })).toBe(2048);
  });
  it("windows: os.freemem(), the available physical memory (MACHINE-34)", () => {
    expect(readAvailableMemoryMb({ platform: "win32", readLinuxMemory: () => null, readVmStat: () => null, readFreeBytes: () => 12 * 1024 * 1024 * 1024 })).toBe(12288);
    expect(readAvailableMemoryMb({ platform: "win32", readLinuxMemory: () => null, readVmStat: () => null, readFreeBytes: () => 0 })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "win32", readLinuxMemory: () => null, readVmStat: () => null, readFreeBytes: () => { throw new Error("no freemem"); } })).toBeNull();
  });
  it("no reliable figure: null, never zero", () => {
    expect(readAvailableMemoryMb({ platform: "darwin", readLinuxMemory: () => null, readVmStat: () => "garbage" })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "darwin", readLinuxMemory: () => null, readVmStat: () => { throw new Error("no vm_stat"); } })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "win32", readLinuxMemory: () => null, readVmStat: () => null })).toBeNull();
    expect(readAvailableMemoryMb({ platform: "linux", readLinuxMemory: () => "MemTotal: 1 kB\n", readVmStat: () => null })).toBeNull();
  });
});
