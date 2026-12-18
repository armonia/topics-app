import os from "node:os";

/** One reading of every core's counters: busy and total milliseconds since boot. */
export interface CpuCounters { busy: number; total: number; at: number }

export interface CpuBusyDeps {
  read: () => CpuCounters | null;
  sleep: (ms: number) => Promise<void>;
}

/** A previous reading older than this no longer describes "now": a fresh short window is taken instead. */
const MAX_DELTA_AGE_MS = 5 * 60_000;
/** The short window taken when there is no usable previous reading. */
const FRESH_WINDOW_MS = 500;

function readCounters(): CpuCounters | null {
  const cpus = os.cpus();
  if (!cpus.length) return null;
  let busy = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    const all = t.user + t.nice + t.sys + t.idle + t.irq;
    total += all;
    busy += all - t.idle;
  }
  return total > 0 ? { busy, total, at: Date.now() } : null;
}

const realDeps: CpuBusyDeps = { read: readCounters, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * How busy the machine's CPU is now, 0-100, or null when it cannot say.
 * From the core counters (`os.cpus()`), not `os.loadavg()`, which is always 0
 * on Windows: the delta since the previous call, or a 500 ms window when there
 * is none recent. Created per process so the delta is the caller's own.
 */
export function createCpuBusyReader(deps: CpuBusyDeps = realDeps) {
  let last: CpuCounters | null = null;
  const percent = (a: CpuCounters, b: CpuCounters): number | null => {
    const total = b.total - a.total;
    if (!(total > 0)) return null;
    return Math.max(0, Math.min(100, Math.round(((b.busy - a.busy) / total) * 100)));
  };
  return async function readCpuBusyPercent(): Promise<number | null> {
    try {
      let prev = last;
      let now = deps.read();
      if (!now) return null;
      if (!prev || now.at - prev.at > MAX_DELTA_AGE_MS || now.total <= prev.total) {
        prev = now;
        await deps.sleep(FRESH_WINDOW_MS);
        now = deps.read();
        if (!now) return null;
      }
      last = now;
      return percent(prev, now);
    } catch { return null; }
  };
}
