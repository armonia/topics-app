/**
 * MEMORY HISTORY ON DISK, opt-in (`machineHealth.historyDays`, 0 = off).
 *
 * Every 5 minutes one JSON line is appended to
 * `<APP_DATA_DIR>/machine-health/memory-history.jsonl`: the kernel memory
 * pressure level, swap used, wired, compressed and available memory, the
 * swap-ins since the previous line, the load average and the five heaviest app
 * groups by memory and by CPU. Lines older than the configured days are pruned.
 *
 * The in-process memory signal (`mem-signal.ts`) keeps two minutes: enough to
 * brake the dispatcher, not enough to say "this machine has been reading swap
 * back from disk all afternoon". This file answers that, and
 * `sustainedSwapPressure` turns it into the `pressure` check of the machine
 * health verdict.
 *
 * The reads (`memory-history-read.ts`) are the ones the memory signal already makes (`vm_stat`,
 * `sysctl vm.swapusage`), one `sysctl` for the pressure level and one `ps`
 * for the app groups, on macOS; `/proc` files and `ps` on Linux; only the load
 * average elsewhere. Every reading that fails is `null`, never a made-up zero.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CheckStatus, SecurityCheck } from "../../shared/machine-health";
import { appFamilyName } from "../services/memory-owners";
import { coded } from "./machine-security-msgs";

export const MEMORY_HISTORY_DIR = "machine-health";
export const MEMORY_HISTORY_FILE = "memory-history.jsonl";
export const MEMORY_HISTORY_STEP_MS = 5 * 60_000;
/** Swap read back from disk in every sample for this long = sustained pressure. */
export const SUSTAINED_WINDOW_S = 2 * 3600;
/** A newest line older than this means the history is not being written (the machine slept, or sampling stopped). */
export const HISTORY_STALE_S = 20 * 60;
/** Two lines further apart than this break a run: a slept machine did not read swap while asleep. */
export const MAX_SAMPLE_GAP_S = 15 * 60;
/** Swap used at or above this share of physical memory is "high". */
export const SWAP_HIGH_SHARE = 0.25;
const TOP_GROUPS = 5;
const PRESSURE_LEVELS: Record<string, MemoryPressureLevel> = { "1": "normal", "2": "warn", "4": "critical" };

export type MemoryPressureLevel = "normal" | "warn" | "critical";

export interface MemoryHistorySample {
  /** Epoch seconds. */
  t: number;
  pressure: MemoryPressureLevel | null;
  memTotalMB: number | null;
  availableMB: number | null;
  wiredMB: number | null;
  compressedMB: number | null;
  swapUsedMB: number | null;
  /** Cumulative pages read back from swap since boot. */
  swapins: number | null;
  /** Pages read back since the previous line; `null` on the first line or after a reboot reset the counter. */
  swapinsDelta: number | null;
  load: [number, number, number];
  topMem: Array<{ name: string; mb: number }>;
  topCpu: Array<{ name: string; pct: number }>;
}

/** What one sampling round read, before the delta against the previous line. */
export type MemoryReading = Omit<MemoryHistorySample, "t" | "swapinsDelta">;

export function memoryHistoryPath(appDataDir: string): string {
  return join(appDataDir, MEMORY_HISTORY_DIR, MEMORY_HISTORY_FILE);
}

// ───────────────────────────── parsers ─────────────────────────────

/** `sysctl -n kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical. */
export function parsePressureLevel(text: string): MemoryPressureLevel | null {
  return PRESSURE_LEVELS[text.trim()] ?? null;
}

/** "Pages wired down" of `vm_stat`, in MB. */
export function parseWiredMB(vmStat: string): number | null {
  const pageSize = Number(vmStat.match(/page size of (\d+) bytes/)?.[1] ?? NaN);
  const wired = Number(vmStat.match(/Pages wired down:\s+(\d+)/)?.[1] ?? NaN);
  return Number.isFinite(pageSize) && Number.isFinite(wired) ? Math.round((wired * pageSize) / 1e6) : null;
}

/** `/proc/meminfo` (values in kB): total, available and swap used, in MB. */
export function parseLinuxMeminfo(text: string): { memTotalMB: number | null; availableMB: number | null; swapUsedMB: number | null } {
  const kb = (name: string): number | null => {
    const n = Number(text.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1] ?? NaN);
    return Number.isFinite(n) ? n : null;
  };
  const mb = (v: number | null) => (v === null ? null : Math.round(v / 1024));
  const swapTotal = kb("SwapTotal");
  const swapFree = kb("SwapFree");
  return {
    memTotalMB: mb(kb("MemTotal")),
    availableMB: mb(kb("MemAvailable")),
    swapUsedMB: swapTotal !== null && swapFree !== null ? mb(swapTotal - swapFree) : null,
  };
}

/** `pswpin` of `/proc/vmstat`: pages read back from swap since boot. */
export function parseLinuxSwapins(text: string): number | null {
  const n = Number(text.match(/^pswpin\s+(\d+)/m)?.[1] ?? NaN);
  return Number.isFinite(n) ? n : null;
}

/** `ps -Ao pcpu=,rss=,command=` summed per app group: the five heaviest by memory and by CPU. */
export function topAppGroups(psText: string, n = TOP_GROUPS): Pick<MemoryReading, "topMem" | "topCpu"> {
  const groups = new Map<string, { kb: number; pct: number }>();
  for (const line of psText.split("\n")) {
    const m = line.match(/^\s*([\d.]+)\s+(\d+)\s+(\S.*)$/);
    if (!m) continue;
    const name = appFamilyName(m[3]!);
    const g = groups.get(name) ?? { kb: 0, pct: 0 };
    g.kb += Number(m[2]);
    g.pct += Number(m[1]);
    groups.set(name, g);
  }
  const all = [...groups.entries()];
  return {
    topMem: all.sort((a, b) => b[1].kb - a[1].kb).slice(0, n).map(([name, g]) => ({ name, mb: Math.round(g.kb / 1024) })),
    topCpu: all.sort((a, b) => b[1].pct - a[1].pct).slice(0, n).map(([name, g]) => ({ name, pct: Math.round(g.pct * 10) / 10 })),
  };
}

// ───────────────────────────── the history ─────────────────────────────

/** The line to append: the reading plus the swap-ins since the previous line. */
export function buildSample(reading: MemoryReading, tS: number, previous: MemoryHistorySample | null): MemoryHistorySample {
  const delta = reading.swapins !== null && previous?.swapins != null && reading.swapins >= previous.swapins
    ? reading.swapins - previous.swapins
    : null;
  return { ...reading, t: tS, swapinsDelta: delta };
}

/** The lines of the file, oldest first; a torn or foreign line is skipped. */
export function parseMemoryHistory(text: string): MemoryHistorySample[] {
  const out: MemoryHistorySample[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as MemoryHistorySample;
      if (typeof row?.t === "number") out.push(row);
    } catch { /* a line cut by a crash: the next one is whole */ }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The lines within the last `days` days. */
export function pruneMemoryHistory(samples: readonly MemoryHistorySample[], nowS: number, days: number): MemoryHistorySample[] {
  const cutoff = nowS - days * 86_400;
  return samples.filter((s) => s.t >= cutoff);
}

function swapHigh(s: MemoryHistorySample): boolean {
  return s.swapUsedMB !== null && s.memTotalMB !== null && s.memTotalMB > 0 && s.swapUsedMB >= s.memTotalMB * SWAP_HIGH_SHARE;
}

/**
 * How long the machine has been under sustained swap pressure, in seconds
 * ending at the newest line: the unbroken run of lines with swap high AND pages
 * read back from swap since the line before. 0 when the newest line is not one
 * of them, or is stale.
 */
export function sustainedSwapSeconds(samples: readonly MemoryHistorySample[], nowS: number): number {
  const newest = samples.at(-1);
  if (!newest || nowS - newest.t > HISTORY_STALE_S) return 0;
  let first: MemoryHistorySample | null = null;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]!;
    if (!swapHigh(s) || !(s.swapinsDelta !== null && s.swapinsDelta > 0)) break;
    if (first && first.t - s.t > MAX_SAMPLE_GAP_S) break;
    first = s;
  }
  return first ? newest.t - first.t : 0;
}

/** Swap is high and read back from disk in every line for at least two hours. */
export function sustainedSwapPressure(samples: readonly MemoryHistorySample[], nowS: number): boolean {
  return sustainedSwapSeconds(samples, nowS) >= SUSTAINED_WINDOW_S;
}

/** The `pressure` check of the machine health verdict, from the history. */
export function pressureCheck(samples: readonly MemoryHistorySample[], nowS: number): SecurityCheck {
  const newest = samples.at(-1);
  if (!newest) return coded("pressure", "unknown", "Storia della memoria ancora vuota", { code: "pressure.empty" });
  const ageMin = Math.floor((nowS - newest.t) / 60);
  if (ageMin * 60 > HISTORY_STALE_S) {
    return coded("pressure", "unknown", `Storia della memoria ferma da ${ageMin} minuti`, { code: "pressure.stale", params: { minutes: ageMin } });
  }
  const swapGB = newest.swapUsedMB === null ? null : Math.round(newest.swapUsedMB / 100) / 10;
  if (sustainedSwapPressure(samples, nowS)) {
    const hours = Math.floor(sustainedSwapSeconds(samples, nowS) / 3600);
    return coded("pressure", "warn", `Swap alto e riletto dal disco da ${hours} ore`, { code: "pressure.sustained", params: { hours, gb: swapGB ?? 0 } });
  }
  const status: CheckStatus = "ok";
  if (swapGB === null) return coded("pressure", status, "Memoria senza pressione prolungata", { code: "pressure.ok" });
  return coded("pressure", status, `Memoria senza pressione prolungata, swap ${swapGB} GB`, { code: "pressure.okSwap", params: { gb: swapGB } });
}

// ───────────────────────────── the sampler ─────────────────────────────

export interface MemoryHistoryDeps {
  path: string;
  /** Days to keep; 0 = off (nothing is read, written or pruned). Re-read every round. */
  historyDays: () => number;
  read: () => Promise<MemoryReading>;
  now: () => number;
  log?: (msg: string) => void;
}

/** How often the file is rewritten without its old lines: appending stays the cheap path. */
const PRUNE_EVERY_MS = 3600_000;

export function createMemoryHistory(deps: MemoryHistoryDeps) {
  let previous: MemoryHistorySample | null | undefined;
  let lastPruneMs = 0;
  let running: Promise<void> | null = null;

  async function readAll(): Promise<MemoryHistorySample[]> {
    try { return parseMemoryHistory(await readFile(deps.path, "utf8")); } catch { return []; }
  }

  async function runOnce(): Promise<void> {
    const days = deps.historyDays();
    if (days <= 0) { previous = undefined; return; }
    const nowMs = deps.now();
    const nowS = Math.floor(nowMs / 1000);
    if (previous === undefined) previous = (await readAll()).at(-1) ?? null;
    const sample = buildSample(await deps.read(), nowS, previous);
    await mkdir(dirname(deps.path), { recursive: true });
    await appendFile(deps.path, `${JSON.stringify(sample)}\n`);
    previous = sample;
    if (nowMs - lastPruneMs >= PRUNE_EVERY_MS) {
      lastPruneMs = nowMs;
      const all = await readAll();
      const kept = pruneMemoryHistory(all, nowS, days);
      if (kept.length < all.length) {
        const tmp = `${deps.path}.${process.pid}.tmp`;
        await writeFile(tmp, kept.map((s) => `${JSON.stringify(s)}\n`).join(""));
        await rename(tmp, deps.path);
      }
    }
  }

  return {
    /** One round: off = nothing; on = append one line, prune at most once an hour. Two rounds at once are one. */
    tick(): Promise<void> {
      if (running) return running;
      running = runOnce()
        .catch((err) => { deps.log?.(`[memory-history] round skipped: ${(err as Error).message}`); })
        .finally(() => { running = null; });
      return running;
    },
  };
}
