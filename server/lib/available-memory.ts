import fs from "node:fs";
import os from "node:os";

const MB = 1024 * 1024;

/** The platform bits the reading needs, injectable so each platform is testable from any host. */
export interface AvailableMemoryDeps {
  platform: NodeJS.Platform;
  readLinuxMemory: () => string | null;
  readVmStat: () => string | null;
  /** Windows only: `os.freemem()`, which there is the kernel's available physical memory (standby included). */
  readFreeBytes?: () => number;
}

/** `MemAvailable` of /proc/meminfo, in MB: what can be handed to new work without swapping. */
export function parseLinuxMemory(text: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text);
  return m ? Math.floor(Number(m[1]) / 1024) : null;
}

/**
 * Reclaimable memory from `vm_stat`, in MB: free + inactive + speculative + purgeable pages.
 * `os.freemem()` is not used on macOS because it counts only the free list, which the kernel keeps near zero.
 */
export function parseVmStat(text: string): number | null {
  const size = /page size of (\d+) bytes/.exec(text);
  if (!size) return null;
  const pages = (label: string): number => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(text);
    return m ? Number(m[1]) : Number.NaN;
  };
  const total = pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + (pages("Pages purgeable") || 0);
  return Number.isFinite(total) ? Math.floor((total * Number(size[1])) / MB) : null;
}

/**
 * Memory a node can still give to new work, in MB, or `null` when the platform has no reliable figure
 * (the field is then left out of the report and the primary falls back to the declared seats).
 */
export function readAvailableMemoryMb(deps: AvailableMemoryDeps = realDeps()): number | null {
  try {
    if (deps.platform === "linux") {
      const text = deps.readLinuxMemory();
      return text ? parseLinuxMemory(text) : null;
    }
    if (deps.platform === "darwin") {
      const text = deps.readVmStat();
      return text ? parseVmStat(text) : null;
    }
    if (deps.platform === "win32") {
      // Without this the Windows node reported nothing and the primary kept its declared seats,
      // the one machine admitted on a fixed number instead of its measured RAM.
      const bytes = deps.readFreeBytes?.();
      return bytes != null && Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes / MB) : null;
    }
  } catch { /* an unreadable source is "not reported" */ }
  return null;
}

function realDeps(): AvailableMemoryDeps {
  return {
    platform: os.platform(),
    readLinuxMemory: () => fs.readFileSync("/proc/meminfo", "utf8"),
    readVmStat: () => {
      const out = Bun.spawnSync(["vm_stat"], { stdout: "pipe", stderr: "ignore", timeout: 2000 });
      return out.exitCode === 0 ? out.stdout.toString() : null;
    },
    readFreeBytes: () => os.freemem(),
  };
}
