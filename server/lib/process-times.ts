/**
 * Two facts about a live process that the `ps` table does not give precisely:
 * its CPU seconds on Linux (`ps time=` counts whole seconds there) and when it
 * started. Read from the kernel, without launching anything.
 */
import { readFileSync } from "node:fs";

/** Linux counts process times in ticks of 1/100 s (`USER_HZ`). */
const TICKS_PER_SECOND = 100;

/** The fields of `/proc/<pid>/stat` after the command name, which may hold spaces; index 0 is the state. */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch { return null; }
}

/** utime + stime in seconds; null off Linux, where `ps` already counts hundredths. */
export function readProcCpuSeconds(pid: number): number | null {
  if (process.platform !== "linux") return null;
  const f = statFields(pid);
  const s = f ? (Number(f[11]) + Number(f[12])) / TICKS_PER_SECOND : NaN;
  return Number.isFinite(s) ? s : null;
}

/** When a pid started, epoch ms; null where the kernel does not say (another user's process on macOS, Windows). */
export const processStartedAt: (pid: number) => number | null = (() => {
  if (process.platform === "linux") {
    let bootMs: number | null = null;
    return (pid: number): number | null => {
      try {
        bootMs ??= Number(/^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]) * 1000;
      } catch { return null; }
      const f = statFields(pid);
      const at = f ? bootMs + (Number(f[19]) / TICKS_PER_SECOND) * 1000 : NaN;
      return Number.isFinite(at) ? Math.round(at) : null;
    };
  }
  if (process.platform !== "darwin") return () => null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      mach_absolute_time: { args: [], returns: FFIType.u64 },
      mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const timeBase = new Uint32Array(2);
    lib.symbols.mach_timebase_info(timeBase);
    const msPerUnit = (timeBase[1] ? timeBase[0]! / timeBase[1] : 1) / 1e6;
    const buffer = new BigUint64Array(64);
    const view = new DataView(buffer.buffer);
    return (pid: number): number | null => {
      try {
        // rusage_info_v2: ri_proc_start_abstime at offset 80, in mach units since boot.
        if (lib.symbols.proc_pid_rusage(pid, 2, buffer) !== 0) return null;
        const age = BigInt(lib.symbols.mach_absolute_time()) - view.getBigUint64(80, true);
        return Math.round(Date.now() - Number(age) * msPerUnit);
      } catch { return null; }
    };
  } catch {
    return () => null;
  }
})();
