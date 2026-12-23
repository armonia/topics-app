/**
 * The real readings behind the memory history (`memory-history.ts`): kept
 * apart so the pure history functions, which the security probe imports, do
 * not pull in the dispatcher's capacity module.
 */
import os from "node:os";
import { parseVmStat, SYSCTL_BIN, VM_STAT_BIN } from "../services/dispatch-capacity";
import { parseSwapUsedMB } from "../services/mem-signal";
import type { Runner } from "./machine-probe-env";
import { parseLinuxMeminfo, parseLinuxSwapins, parsePressureLevel, parseWiredMB, topAppGroups, type MemoryReading } from "./memory-history";

const PS_BIN = "/bin/ps";

export interface MemoryReadDeps {
  platform: NodeJS.Platform;
  run: Runner;
  readFile: (path: string) => Promise<string | null>;
  loadavg: () => number[];
  totalmem: () => number;
}

/** One reading of this machine; every source that fails leaves its fields `null`. */
export async function readMemory(deps: MemoryReadDeps): Promise<MemoryReading> {
  const l = deps.loadavg();
  const load: [number, number, number] = [l[0] ?? 0, l[1] ?? 0, l[2] ?? 0].map((x) => Math.round(x * 100) / 100) as [number, number, number];
  const memTotalMB = Math.round(deps.totalmem() / 1e6) || null;
  const empty: MemoryReading = {
    pressure: null, memTotalMB, availableMB: null, wiredMB: null, compressedMB: null,
    swapUsedMB: null, swapins: null, load, topMem: [], topCpu: [],
  };
  const text = async (argv: string[]) => {
    const r = await deps.run(argv).catch(() => null);
    return r && !r.missing && !r.timedOut && r.code === 0 ? r.stdout : null;
  };
  if (deps.platform === "darwin") {
    const [vm, swap, level, ps] = await Promise.all([
      text([VM_STAT_BIN]),
      text([SYSCTL_BIN, "-n", "vm.swapusage"]),
      text([SYSCTL_BIN, "-n", "kern.memorystatus_vm_pressure_level"]),
      text([PS_BIN, "-Ao", "pcpu=,rss=,command="]),
    ]);
    const parsed = vm ? parseVmStat(vm) : null;
    const pageMB = (pages: number | null) => (pages !== null && parsed?.pageSize ? Math.round((pages * parsed.pageSize) / 1e6) : null);
    return {
      ...empty,
      pressure: level ? parsePressureLevel(level) : null,
      availableMB: parsed?.availGB != null ? Math.round(parsed.availGB * 1000) : null,
      wiredMB: vm ? parseWiredMB(vm) : null,
      compressedMB: pageMB(parsed?.compressorPages ?? null),
      swapUsedMB: swap ? parseSwapUsedMB(swap) : null,
      swapins: parsed?.swapins ?? null,
      ...(ps ? topAppGroups(ps) : {}),
    };
  }
  if (deps.platform === "linux") {
    const [meminfo, vmstat, ps] = await Promise.all([
      deps.readFile("/proc/meminfo"),
      deps.readFile("/proc/vmstat"),
      text(["ps", "-Ao", "pcpu=,rss=,command="]),
    ]);
    const mem = meminfo ? parseLinuxMeminfo(meminfo) : null;
    return {
      ...empty,
      memTotalMB: mem?.memTotalMB ?? memTotalMB,
      availableMB: mem?.availableMB ?? null,
      swapUsedMB: mem?.swapUsedMB ?? null,
      swapins: vmstat ? parseLinuxSwapins(vmstat) : null,
      ...(ps ? topAppGroups(ps) : {}),
    };
  }
  return empty;
}

/** The real sources of this machine. */
export function localMemoryReadDeps(run: Runner, readText: (path: string) => Promise<string | null>): MemoryReadDeps {
  return { platform: process.platform, run, readFile: readText, loadavg: os.loadavg, totalmem: os.totalmem };
}
