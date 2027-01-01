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

