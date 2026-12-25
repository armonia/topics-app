/**
 * The raw readings behind `services/machine-heat.ts`.
 *
 * CPU and load come from `os` (no spawn). Thermal state and GPU need a macOS
 * tool each, read at most every `SLOW_MS`: the whole reading has to stay under
 * 1% of a core. A tool that does not answer is `null`, never zero.
 */
import os from "node:os";
import { captureWithDeadline } from "./bounded-capture";

const SLOW_MS = 30_000;

export interface CpuTimes { idle: number; total: number }

export function cpuTimes(cpus: ReturnType<typeof os.cpus> = os.cpus()): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** Busy share between two readings, 0-100; null without a base. */
export function cpuPercent(before: CpuTimes | null, after: CpuTimes): number | null {
  if (!before) return null;
  const total = after.total - before.total;
  if (total <= 0) return null;
  return Math.round(Math.max(0, Math.min(1, 1 - (after.idle - before.idle) / total)) * 100);
}

/** `ioreg -r -d 1 -w0 -c IOAccelerator`: the busiest accelerator's "Device Utilization %". */
export function parseGpuPercent(text: string): number | null {
  const all = [...text.matchAll(/"Device Utilization %"\s*=\s*(\d+)/g)].map((m) => Number(m[1]));
  return all.length ? Math.max(...all) : null;
}

/** `NSProcessInfo.thermalState` printed by `osascript`: 0 to 3. */
export function parseThermalState(text: string): number | null {
  const n = Number(text.trim());
  return text.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= 3 ? n : null;
}

const read = async (argv: string[]): Promise<string | null> => (await captureWithDeadline(argv, 4_000, { LC_ALL: "C" }))?.text ?? null;

export function createHeatSensors(platform: NodeJS.Platform = process.platform, now: () => number = Date.now) {
  let base: CpuTimes | null = null;
  let slowAt = 0;
  let gpuPct: number | null = null;
  let thermal: number | null = null;

  return async function sample(cores: number, memoryPressure: boolean) {
    const times = cpuTimes();
    const cpuPct = cpuPercent(base, times);
    base = times;
    if (platform === "darwin" && now() - slowAt >= SLOW_MS) {
      slowAt = now();
      const [gpu, heat] = await Promise.all([
        read(["/usr/sbin/ioreg", "-r", "-d", "1", "-w0", "-c", "IOAccelerator"]),
        read(["/usr/bin/osascript", "-l", "JavaScript", "-e", "ObjC.import('Foundation'); $.NSProcessInfo.processInfo.thermalState"]),
      ]);
      gpuPct = gpu === null ? null : parseGpuPercent(gpu);
      thermal = heat === null ? null : parseThermalState(heat);
    }
    const load = os.loadavg()[0] ?? 0;
    return { cpuPct, gpuPct, thermal, loadPerCore: load > 0 ? load / Math.max(1, cores) : null, memoryPressure };
  };
}
