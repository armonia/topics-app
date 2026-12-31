import fs from "node:fs";
import os from "node:os";
import { runBounded } from "../../scripts/lib/git/bounded-spawn";

const MB = 1024 * 1024;

/** The platform bits the reading needs, injectable so each platform is testable from any host. */
export interface AvailableMemoryDeps {
  platform: NodeJS.Platform;
  /** Linux only: reads procfs and cgroupfs, so the report carries the room of the cgroup Topics runs in (MACHINE-25). */
  read: ReadText;
  readVmStat: () => string | null;
  /** Windows only: `os.freemem()`, which there is the kernel's available physical memory (standby included). */
  readFreeBytes?: () => number;
}

/** `MemAvailable` of /proc/meminfo, in MB: what can be handed to new work without swapping. */
export function parseLinuxMemory(text: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text);
  return m ? Math.floor(Number(m[1]) / 1024) : null;
}

/** One text file, `null` when it is absent or unreadable. Injectable so the procfs and cgroupfs readings run on fake trees. */
export type ReadText = (path: string) => string | null;

export function readTextSync(path: string): string | null {
  try { return fs.readFileSync(path, "utf8"); } catch { return null; }
}

/** The cgroup v2 line of /proc/self/cgroup (`0::/system.slice/topics.service`): the path of this process's group. */
export function parseCgroupV2Path(text: string): string | null {
  const m = /^0::(\/\S*)$/m.exec(text);
  return m ? m[1]! : null;
}

/** Root and mount point of the cgroup2 filesystem, from /proc/self/mountinfo (`id parent dev root mountpoint ... - cgroup2 ...`). */
export function parseCgroup2Mount(text: string): { root: string; mountPoint: string } | null {
  const decodeEscapes = (field: string) => field.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
  for (const line of text.split("\n")) {
    const sep = line.indexOf(" - ");
    if (sep < 0 || line.slice(sep + 3).split(" ")[0] !== "cgroup2") continue;
    const fields = line.slice(0, sep).split(" ");
    if (fields.length >= 5) return { root: decodeEscapes(fields[3]!), mountPoint: decodeEscapes(fields[4]!) };
  }
  return null;
}

/**
 * What one group may still take before the kernel throttles or kills it, in bytes, or `null`
 * when the group sets no limit. The lower of `memory.high` and `memory.max` that is not "max",
 * minus `memory.current`, plus the reclaimable page cache (`inactive_file` of `memory.stat`):
 * the kernel drops those pages before it throttles, so counting them as used would hold cards
 * on a group that is only caching files.
 */
function groupHeadroomBytes(read: ReadText, dir: string): number | null {
  const limit = (file: string): number | null => {
    const text = read(`${dir}/${file}`)?.trim();
    return text && /^\d+$/.test(text) ? Number(text) : null;
  };
  const limits = [limit("memory.high"), limit("memory.max")].filter((n): n is number => n != null);
  if (limits.length === 0) return null;
  const current = limit("memory.current");
  if (current == null) return null;
  const inactive = /^inactive_file (\d+)$/m.exec(read(`${dir}/memory.stat`) ?? "");
  return Math.max(0, Math.min(...limits) - current + (inactive ? Number(inactive[1]) : 0));
}

/**
 * The tightest headroom along this process's cgroup v2 branch, in bytes, or `null` with no
 * cgroup v2 or no limit anywhere. The group is read from /proc/self/cgroup and the mount from
 * /proc/self/mountinfo, never a hard-wired path; every ancestor is read because a slice's
 * limit binds the services under it.
 */
export function cgroupHeadroomBytes(read: ReadText): number | null {
  const ownText = read("/proc/self/cgroup");
  const mountText = read("/proc/self/mountinfo");
  const own = ownText ? parseCgroupV2Path(ownText) : null;
  const mount = mountText ? parseCgroup2Mount(mountText) : null;
  if (!own || !mount) return null;
  const root = mount.root === "/" ? "" : mount.root;
  if (root && own !== root && !own.startsWith(`${root}/`)) return null;
  const parts = own.slice(root.length).split("/").filter(Boolean);
  const base = mount.mountPoint.replace(/\/$/, "");
  let minHeadroom: number | null = null;
  for (let depth = parts.length; depth > 0; depth--) {
    const headroom = groupHeadroomBytes(read, `${base}/${parts.slice(0, depth).join("/")}`);
    if (headroom != null && (minHeadroom == null || headroom < minHeadroom)) minHeadroom = headroom;
  }
  return minHeadroom;
}

/**
 * What new work can take on this Linux machine, in MB: the host's `MemAvailable`, capped by the
 * headroom of the cgroup Topics runs in. On the server Topics is a systemd service with
 * `MemoryHigh`, and the host alone read 23 GB free while the service sat at its ceiling in swap.
 */
export function readLinuxAvailableMb(read: ReadText = readTextSync): number | null {
  const meminfo = read("/proc/meminfo");
  const host = meminfo ? parseLinuxMemory(meminfo) : null;
  if (host == null) return null;
  const headroom = cgroupHeadroomBytes(read);
  return headroom == null ? host : Math.min(host, Math.floor(headroom / MB));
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
      // The same reading the primary gates on: the host capped by Topics' cgroup. A node under
      // MemoryHigh reported the host's figure and was sent cards its service had no room for.
      return readLinuxAvailableMb(deps.read);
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

/**
 * `readAvailableMemoryMb` for a request path: on macOS `vm_stat` runs off the loop with a 2 s deadline,
 * so a saturated Mac (20/12/2026) cannot stop every other request behind it. A `vm_stat` that does not
 * answer reads as "not reported", and the skip is logged. Other platforms read files, which cost no process.
 */
export async function readAvailableMemoryMbOffLoop(): Promise<number | null> {
  const deps = realDeps();
  if (deps.platform !== "darwin") return readAvailableMemoryMb(deps);
  try {
    const r = await runBounded(["vm_stat"], { stdout: "pipe", stderr: "pipe", timeoutMs: 2_000 });
    if (r.timedOut) console.warn("[available-memory] vm_stat skipped: no answer within 2 s");
    return r.exitCode === 0 ? parseVmStat(r.stdout) : null;
  } catch { return null; }
}

function realDeps(): AvailableMemoryDeps {
  return {
    platform: os.platform(),
    read: readTextSync,
    readVmStat: () => {
      const out = Bun.spawnSync(["vm_stat"], { stdout: "pipe", stderr: "ignore", timeout: 2000 });
      return out.exitCode === 0 ? out.stdout.toString() : null;
    },
    readFreeBytes: () => os.freemem(),
  };
}
