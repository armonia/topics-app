/**
 * THE CPU OF PROCESSES THAT ARE ALREADY GONE.
 *
 * Two readings of the process table see only who is alive at both ends. A `tsc`,
 * a `git` call or a test shard started and finished in between is in neither,
 * and on 24/12 1,500 processes were born every 20 seconds: the fleet read 2.7
 * cores on a Mac with load 58. The kernel keeps their time on the parent that
 * waited for them (`cutime`/`cstime` on Linux, `ri_child_*_time` on macOS):
 * the growth of that counter is the CPU the snapshots missed.
 *
 * A child that was alive at the previous reading was already counted up to then:
 * what it had is taken off its parent's growth.
 */
import { readFileSync } from "node:fs";

export interface ReapRow { pid: number; ppid: number; command: string; cpuSeconds: number }

/** Linux counts process times in ticks of 1/100 s (`USER_HZ`). */
const LINUX_TICKS_PER_SECOND = 100;

/** CPU seconds of the children `pid` has waited for, or null where the kernel does not say. */
export const readChildCpuSeconds: (pid: number) => number | null = (() => {
  if (process.platform === "linux") {
    return (pid: number): number | null => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        // The fields after the command name, which may hold spaces: cutime and cstime are the 14th and 15th.
        const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const ticks = Number(f[13]) + Number(f[14]);
        return Number.isFinite(ticks) ? ticks / LINUX_TICKS_PER_SECOND : null;
      } catch { return null; }
    };
  }
  if (process.platform !== "darwin") return () => null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    // The times are in mach units, not nanoseconds: 125/3 on Apple silicon, 1/1 on Intel.
    const timeBase = new Uint32Array(2);
    lib.symbols.mach_timebase_info(timeBase);
    const nsPerUnit = timeBase[1] ? timeBase[0]! / timeBase[1] : 1;
    const buffer = new BigUint64Array(64);
    const view = new DataView(buffer.buffer);
    return (pid: number): number | null => {
      try {
        // rusage_info_v2: ri_child_user_time at 96, ri_child_system_time at 104.
        if (lib.symbols.proc_pid_rusage(pid, 2, buffer) !== 0) return null;
        const units = view.getBigUint64(96, true) + view.getBigUint64(104, true);
        return (Number(units) * nsPerUnit) / 1e9;
      } catch { return null; }
    };
  } catch {
    return () => null;
  }
})();

interface Seen { ppid: number; command: string; own: number; children: number }

/** CPU seconds, spent since the previous reading, by processes reaped by one of `ours`. */
export function createReapedCpu(read: (pid: number) => number | null = readChildCpuSeconds) {
  let prev = new Map<number, Seen>();
  return (rows: readonly ReapRow[], ours: ReadonlySet<number>): number => {
    const now = new Map<number, Seen>();
    for (const r of rows) {
      if (!ours.has(r.pid)) continue;
      const children = read(r.pid);
      if (children != null) now.set(r.pid, { ppid: r.ppid, command: r.command, own: r.cpuSeconds, children });
    }
    // What the vanished ones had already been counted for, by parent.
    const already = new Map<number, number>();
    for (const [pid, p] of prev) {
      if (now.get(pid)?.command === p.command) continue;
      already.set(p.ppid, (already.get(p.ppid) ?? 0) + p.own + p.children);
    }
    let seconds = 0;
    for (const [pid, n] of now) {
      const p = prev.get(pid);
      if (!p || p.command !== n.command) continue;
      seconds += Math.max(0, n.children - p.children - (already.get(pid) ?? 0));
    }
    prev = now;
    return seconds;
  };
}
