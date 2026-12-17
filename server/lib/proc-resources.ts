/**
 * WHAT ONE PROCESS USES, READ FROM THE KERNEL WITHOUT SPAWNING ANYTHING.
 *
 * The card resource sampler (`server/services/card-resources.ts`) reads, every
 * few seconds, every process of the machine once: where it stands (its cwd,
 * which is how a process is attributed to a card's worktree), how much memory
 * it holds, how much CPU time and how many disk bytes it has used since it
 * started. One reading per process, all syscalls or `/proc` files: never a
 * `ps` per card, never a monitoring process per card.
 *
 *  · Linux: `/proc/<pid>/cwd` (a link), `/proc/<pid>/stat` (utime + stime in
 *    clock ticks), `/proc/<pid>/io` (`read_bytes` / `write_bytes`, the bytes
 *    that reached the block layer), `/proc/<pid>/status` (`VmRSS`).
 *  · macOS: `proc_pid_rusage` (rusage_info_v2: user and system time in mach
 *    absolute units, `ri_diskio_bytesread/written`, `ri_phys_footprint`) and
 *    `proc_pidinfo(PROC_PIDVNODEPATHINFO)` for the cwd, through `bun:ffi`.
 *
 * NETWORK IS NOT PER PROCESS. Neither kernel keeps a byte count per process
 * that a non-root reader can see, so the network is read per interface for the
 * whole machine (`/proc/net/dev` on Linux, `netstat -ibn` on macOS) and the
 * board says so: it is never split across cards.
 *
 * Every reader answers `null` when the platform cannot say, never throws.
 */
import { readFileSync, readlinkSync } from "node:fs";
import { SPAWN_TIMEOUT, spawnBounded } from "./bounded-spawn";
import { recordServerSpawn } from "./spawn-metrics";

/** One process, as the sampler needs it. Every field is null when unreadable. */
export interface ProcReading {
  /** Working directory: the card a process belongs to is the worktree it stands in. */
  cwd: string | null;
  /** Memory held now, KB (footprint on macOS, resident on Linux). */
  memKB: number | null;
  /** User + system CPU time since the process started, nanoseconds. */
  cpuNs: number | null;
  /** Bytes read from / written to storage since the process started. */
  diskReadBytes: number | null;
  diskWriteBytes: number | null;
  /** Short command name, for the per-card process list. */
  name: string | null;
}

export interface ProcReader {
  read(pid: number): ProcReading;
  /** Which platform reader answered, for the declared cost. */
  readonly platform: "linux" | "darwin" | "none";
}

const EMPTY: ProcReading = { cwd: null, memKB: null, cpuNs: null, diskReadBytes: null, diskWriteBytes: null, name: null };

// ── Linux ────────────────────────────────────────────────────────────────────

/** Clock ticks per second of `/proc/<pid>/stat`: USER_HZ is 100 on every Linux ABI in use. */
const LINUX_TICKS_PER_S = 100;

/** utime + stime of one `/proc/<pid>/stat` line, in ticks. The name can hold spaces and parentheses: fields are read after the LAST `)`. */
export function parseProcStatCpuTicks(stat: string): number | null {
  const end = stat.lastIndexOf(")");
  if (end < 0) return null;
  // After ") " the fields start at #3 (state); utime is #14, stime #15.
  const f = stat.slice(end + 2).trim().split(/\s+/);
  const utime = Number(f[11]);
  const stime = Number(f[12]);
  return Number.isFinite(utime) && Number.isFinite(stime) ? utime + stime : null;
}

/** `read_bytes` and `write_bytes` of `/proc/<pid>/io`. */
export function parseProcIo(io: string): { read: number; write: number } | null {
  const read = io.match(/^read_bytes:\s*(\d+)/m);
  const write = io.match(/^write_bytes:\s*(\d+)/m);
  return read && write ? { read: Number(read[1]), write: Number(write[1]) } : null;
}

/** `VmRSS` of `/proc/<pid>/status`, KB. Kernel threads have none. */
export function parseVmRssKB(status: string): number | null {
  const m = status.match(/^VmRSS:\s*(\d+)\s*kB/m);
  return m ? Number(m[1]) : null;
}

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function linuxReader(): ProcReader {
  return {
    platform: "linux",
    read(pid) {
      const base = `/proc/${pid}`;
      let cwd: string | null = null;
      try { cwd = readlinkSync(`${base}/cwd`); } catch { /* gone, or another user's */ }
      const stat = readText(`${base}/stat`);
      const ticks = stat ? parseProcStatCpuTicks(stat) : null;
      const io = readText(`${base}/io`);
      const disk = io ? parseProcIo(io) : null;
      const status = readText(`${base}/status`);
      const name = readText(`${base}/comm`)?.trim() || null;
      return {
        cwd,
        memKB: status ? parseVmRssKB(status) : null,
        cpuNs: ticks == null ? null : (ticks * 1e9) / LINUX_TICKS_PER_S,
        diskReadBytes: disk?.read ?? null,
        diskWriteBytes: disk?.write ?? null,
        name,
      };
    },
  };
}

// ── macOS ────────────────────────────────────────────────────────────────────

/**
 * Offsets in `struct rusage_info_v2` (sys/resource.h): 16 bytes of uuid, then
 * `uint64_t` fields. user_time #0 → 16, system_time #1 → 24, phys_footprint
 * #7 → 72 (the same field `fleet-usage.ts` reads), diskio_bytesread #16 → 144,
 * diskio_byteswritten #17 → 152.
 */
export const RUSAGE_V2 = { userTime: 16, systemTime: 24, physFootprint: 72, diskRead: 144, diskWrite: 152 } as const;

/**
 * `struct proc_vnodepathinfo` = two `vnode_info_path` (cwd, then root), each a
 * 152-byte `vnode_info` followed by a MAXPATHLEN (1024) path: the cwd's path
 * starts at 152.
 */
const VNODE_INFO_SIZE = 152;
const VNODE_PATHINFO_SIZE = 2 * (VNODE_INFO_SIZE + 1024);
const PROC_PIDVNODEPATHINFO = 9;

/** A NUL-terminated C string out of a byte buffer. */
export function cString(bytes: Uint8Array, offset: number, max: number): string {
  let end = offset;
  while (end < offset + max && end < bytes.length && bytes[end] !== 0) end++;
  return new TextDecoder().decode(bytes.subarray(offset, end));
}

function darwinReader(): ProcReader | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null instead of failing the module load
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      proc_name: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    // Mach absolute units to nanoseconds: 1/1 on Intel, 125/3 on Apple silicon.
    const tb = new Uint32Array(2);
    lib.symbols.mach_timebase_info(ptr(tb));
    const numer = tb[0] || 1;
    const denom = tb[1] || 1;
    const usage = new BigUint64Array(64);
    const usageView = new DataView(usage.buffer);
    const pathBuf = new Uint8Array(VNODE_PATHINFO_SIZE);
    const nameBuf = new Uint8Array(256);
    const u64 = (off: number) => Number(usageView.getBigUint64(off, true));
    return {
      platform: "darwin",
      read(pid) {
        let cwd: string | null = null;
        let name: string | null = null;
        try {
          if (lib.symbols.proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, ptr(pathBuf), VNODE_PATHINFO_SIZE) > 0) {
            cwd = cString(pathBuf, VNODE_INFO_SIZE, 1024) || null;
          }
          if (lib.symbols.proc_name(pid, ptr(nameBuf), nameBuf.length) > 0) name = cString(nameBuf, 0, nameBuf.length) || null;
          // RUSAGE_INFO_V2 = 2. Non-zero: the pid is gone or not readable.
          if (lib.symbols.proc_pid_rusage(pid, 2, usage) !== 0) return { ...EMPTY, cwd, name };
          const mach = u64(RUSAGE_V2.userTime) + u64(RUSAGE_V2.systemTime);
          const fp = u64(RUSAGE_V2.physFootprint);
          return {
            cwd,
            name,
            memKB: fp > 0 ? Math.round(fp / 1024) : null,
            cpuNs: (mach * numer) / denom,
            diskReadBytes: u64(RUSAGE_V2.diskRead),
            diskWriteBytes: u64(RUSAGE_V2.diskWrite),
          };
        } catch {
          return { ...EMPTY, cwd, name };
        }
      },
    };
  } catch {
    return null;
  }
}

let reader: ProcReader | null = null;

/** The reader of this platform, built once. On Windows, or without FFI on macOS, every field reads null. */
export function procReader(): ProcReader {
  if (reader) return reader;
  if (process.platform === "linux") reader = linuxReader();
  else if (process.platform === "darwin") reader = darwinReader();
  reader ??= { platform: "none", read: () => EMPTY };
  return reader;
}

// ── Network, per interface, machine-wide ─────────────────────────────────────

/** Bytes received and sent by every interface but loopback since boot. */
export interface NetCounters { rxBytes: number; txBytes: number }

/** `/proc/net/dev`: `iface: rx_bytes … (8 fields) tx_bytes …`. Loopback is not the network. */
export function parseProcNetDev(text: string): NetCounters | null {
  let rx = 0;
  let tx = 0;
  let seen = false;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m || m[1] === "lo") continue;
    const f = m[2]!.trim().split(/\s+/).map(Number);
    if (f.length < 9 || !Number.isFinite(f[0]) || !Number.isFinite(f[8])) continue;
    rx += f[0]!;
    tx += f[8]!;
    seen = true;
  }
  return seen ? { rxBytes: rx, txBytes: tx } : null;
}

/**
 * `netstat -ibn` on macOS: one `<Link#N>` row per interface carries its byte
 * counters (the address rows repeat them). Columns: Name Mtu Network Address
 * Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll; a row without an address has one
 * column fewer, so the counters are read from the END of the row.
 */
export function parseNetstatIbn(text: string): NetCounters | null {
  let rx = 0;
  let tx = 0;
  let seen = false;
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || !f[2]?.startsWith("<Link#") || f[0]!.startsWith("lo")) continue;
    // ... Ibytes Opkts Oerrs Obytes Coll
    const obytes = Number(f[f.length - 2]);
    const ibytes = Number(f[f.length - 5]);
    if (!Number.isFinite(ibytes) || !Number.isFinite(obytes)) continue;
    rx += ibytes;
    tx += obytes;
    seen = true;
  }
  return seen ? { rxBytes: rx, txBytes: tx } : null;
}

/** The machine's network counters now, or null when the platform cannot say. On macOS this is one short `netstat` per call. */
export async function readNetCounters(): Promise<NetCounters | null> {
  if (process.platform === "linux") {
    const text = readText("/proc/net/dev");
    return text ? parseProcNetDev(text) : null;
  }
  if (process.platform !== "darwin") return null;
  try {
    recordServerSpawn("other", "netCounters");
    const proc = spawnBounded(["netstat", "-ibn"], { stdout: "pipe", stderr: "ignore", timeoutMs: SPAWN_TIMEOUT.query });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    return parseNetstatIbn(text);
  } catch {
    return null;
  }
}
