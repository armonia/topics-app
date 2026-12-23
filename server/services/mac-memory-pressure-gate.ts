/**
 * THE macOS MEMORY-PRESSURE GATE: the kernel's own signs, which close
 * admissions even when the "available memory" figure says there is room.
 *
 * WHY. On 18/12/2026 at 16:40 Beeper and Discord would not open on the
 * developer's Mac: 31 GB used of 32, 110-830 MB free, 8.5 GB compressed, swap
 * at 4.7 GB of 6, the CPU 60% idle, and the dispatcher kept starting cards.
 * Under compression and swap the reclaimable-page figures stay high, so a floor
 * that reads them alone sees room that is not there. Any ONE of these closes
 * the gate:
 *
 *  - swap GROWING: swap used up by more than `swapGrowthMB` over the last
 *    `swapGrowthMin` minutes (`sysctl vm.swapusage`);
 *  - the machine out of AVAILABLE memory AND compressing: the reclaimable
 *    total (`parseVmStat().availGB`: free + speculative + purgeable +
 *    file-backed pages) under `freeMB` together with RAM held by the
 *    compressor over `compressorPct` of total RAM ("Pages occupied by
 *    compressor");
 *  - the kernel's pressure level at or above `pressureLevel`
 *    (`sysctl kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical).
 *
 * WHY A STILL SWAP NEVER CLOSES IT. Measured on the same Mac at 18/12/2026
 * 17:05 with nothing in crisis (kernel level 1, 2.4 GB free): swap at 61%,
 * still for the 48 s of samples, and 24.5% compressed. macOS gives swap back
 * only when the pages are read again, and the allocated total moves (4 GB
 * then, 6 GB at 16:40), so a share alone stays high for hours of ordinary use
 * with nothing to empty it. Swap that grows is the machine paging out now;
 * swap that sits is old debt.
 *
 * WHY THE COMPRESSOR NEEDS THE AVAILABLE MEMORY, NOT "PAGES FREE". The same
 * Mac sits at 19-25% compressed in ordinary use (24.5% at 17:05, level 1); the
 * 16:40 crisis read 26%. The share alone cannot tell them apart. "Pages free"
 * cannot either: macOS keeps it near zero by design (20/12/2026 18:40: 70 MB
 * free, kernel level 1, swap 0, 8.6 GB available, and the gate closed 345 times
 * on 17 cards in one hour on 19/12). The available total is the honest figure;
 * the crisis itself is caught by swap growth and the kernel level.
 *
 * Pure over one reading plus a swap history: the probe lives in
 * `dispatch-capacity.ts` (`probeVm`), the history in `createSwapHistory`, the
 * thresholds in the settings (`shared/memory-gate-settings.ts`). Off macOS it
 * never closes: the thresholds are calibrated on the macOS compressor and swap
 * file, and a Linux box is judged by its own cgroup reading.
 */

import {
  DEFAULT_MEM_GATE_COMPRESSOR_PCT,
  DEFAULT_MEM_GATE_FREE_MB,
  DEFAULT_MEM_GATE_PRESSURE_LEVEL,
  DEFAULT_MEM_GATE_SWAP_GROWTH_MB,
  DEFAULT_MEM_GATE_SWAP_GROWTH_MIN,
  MEM_GATE_SWAP_GROWTH_MIN_RANGE,
} from "../../shared/memory-gate-settings";
import { MEM_SAMPLE_GAP_MS, type MemSample } from "./mem-signal";

export interface MacMemoryPressureReading {
  platform: NodeJS.Platform;
  swapUsedMB: number | null;
  swapTotalMB: number | null;
  /**
   * How much swap used grew over the growth window (newest reading minus the
   * lowest in the window), MB; `null` with fewer than two readings.
   */
  swapGrowthMB: number | null;
  compressorPages: number | null;
  pageSize: number | null;
  /** `os.totalmem()`, bytes. */
  totalRamBytes: number | null;
  /** `kern.memorystatus_vm_pressure_level`, or `null` when unreadable. */
  pressureLevel: number | null;
  /**
   * Available memory in MB (`parseVmStat().availGB`: free + speculative +
   * purgeable + file-backed pages), or `null` when unreadable. With `null` the
   * compressor check stays quiet.
   */
  availMB: number | null;
}

export interface MacMemoryPressureThresholds {
  /** The gate closes AT OR ABOVE this kernel level. */
  pressureLevel: number;
  /** Available memory, MB, UNDER which a high compressor closes the gate. 0 = never. */
  freeMB: number;
  /** Percent of total RAM held by the compressor; with available memory short, the gate closes ABOVE it. */
  compressorPct: number;
  /** Swap growth, MB, ABOVE which the gate closes. */
  swapGrowthMB: number;
  /** The window of the swap growth, minutes. */
  swapGrowthMin: number;
}

export const DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS: MacMemoryPressureThresholds = {
  pressureLevel: DEFAULT_MEM_GATE_PRESSURE_LEVEL,
  freeMB: DEFAULT_MEM_GATE_FREE_MB,
  compressorPct: DEFAULT_MEM_GATE_COMPRESSOR_PCT,
  swapGrowthMB: DEFAULT_MEM_GATE_SWAP_GROWTH_MB,
  swapGrowthMin: DEFAULT_MEM_GATE_SWAP_GROWTH_MIN,
};

export type MacMemoryPressureCause = "swap" | "compressor" | "pressure";

export interface MacMemoryPressureVerdict {
  /** The first condition crossed, in the order swap, compressor, pressure. */
  cause: MacMemoryPressureCause;
  /** The sentence for the card and the log, with the numbers. */
  reason: string;
}

const gb = (n: number) => n.toFixed(1).replace(".", ",");
const pct = (n: number) => `${Math.round(n)}%`;
const TAIL = "Non ammetto altre card finché non rientra. Niente è andato perso.";

/** `null` = the gate is open (or off macOS); otherwise why it is closed. */
export function macMemoryPressureVerdict(
  r: MacMemoryPressureReading,
  t: MacMemoryPressureThresholds = DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS,
): MacMemoryPressureVerdict | null {
  if (r.platform !== "darwin") return null;

  if (r.swapGrowthMB != null && r.swapGrowthMB > t.swapGrowthMB) {
    const now = r.swapUsedMB != null && r.swapTotalMB != null && r.swapTotalMB > 0
      ? `, ora ${gb(r.swapUsedMB / 1024)} GB su ${gb(r.swapTotalMB / 1024)}`
      : "";
    return {
      cause: "swap",
      reason: `Memoria sotto pressione (swap): lo swap è cresciuto di ${gb(r.swapGrowthMB / 1024)} GB negli ultimi ${t.swapGrowthMin} minuti${now}, ` +
        `sopra la soglia di ${gb(t.swapGrowthMB / 1024)} GB. ${TAIL}`,
    };
  }

  if (r.availMB != null && r.availMB < t.freeMB
    && r.compressorPages != null && r.pageSize != null && r.totalRamBytes != null && r.totalRamBytes > 0) {
    const bytes = r.compressorPages * r.pageSize;
    const share = (bytes / r.totalRamBytes) * 100;
    if (share > t.compressorPct) {
      return {
        cause: "compressor",
        reason: `Memoria sotto pressione (compressione): ${gb(bytes / 1024 ** 3)} GB compressi su ${gb(r.totalRamBytes / 1024 ** 3)} di RAM, ` +
          `il ${pct(share)}, sopra la soglia del ${pct(t.compressorPct)}, e solo ${Math.round(r.availMB)} MB disponibili, sotto i ${t.freeMB}. ${TAIL}`,
      };
    }
  }

  if (r.pressureLevel != null && r.pressureLevel >= t.pressureLevel) {
    const name = r.pressureLevel >= 4 ? "critical" : "warn";
    return {
      cause: "pressure",
      reason: `Memoria sotto pressione (kernel): il livello di pressione di macOS è ${r.pressureLevel} (${name}), ` +
        `alla soglia ${t.pressureLevel} o sopra. ${TAIL}`,
    };
  }

  return null;
}

/**
 * A READING STAGED BY THE E2E SERVER (`POST /api/test/mac-memory-pressure`,
 * `routes/e2e.ts`), judged by the real verdict above in place of the probe.
 *
 * The gate closes only on macOS, and only with a Mac really out of memory: a
 * test that wants the card to say why it waits cannot get there on a Linux
 * runner, nor should it send a developer's Mac into swap. Only the READING is
 * staged: the verdict, its sentence, the resource block, the tick, the chip and
 * the thread line are the production ones. `null` = the probe speaks again.
 * Nothing outside the test route writes it.
 */
let stagedReading: MacMemoryPressureReading | null = null;

/** Test server only (`routes/e2e.ts`). */
export function stageMacMemoryPressureReading(r: MacMemoryPressureReading | null): void {
  stagedReading = r;
}

export function stagedMacMemoryPressureReading(): MacMemoryPressureReading | null {
  return stagedReading;
}

/** `sysctl -n kern.memorystatus_vm_pressure_level`: one integer, `null` otherwise. */
export function parsePressureLevel(out: string): number | null {
  const m = /^\s*(\d+)\s*$/.exec(out);
  return m ? Number(m[1]) : null;
}

export interface SwapPoint {
  at: number;
  usedMB: number;
}

/**
 * Swap growth over `windowMs` ending at the NEWEST point: its reading minus the
 * lowest reading in the window (so swap that dipped and climbed again counts).
 * `null` with fewer than two points in the window.
 */
export function swapGrowthMB(points: readonly SwapPoint[], windowMs: number): number | null {
  const last = points.at(-1);
  if (!last) return null;
  const inWindow = points.filter((p) => p.at >= last.at - windowMs && p.at <= last.at);
  if (inWindow.length < 2) return null;
  return last.usedMB - Math.min(...inWindow.map((p) => p.usedMB));
}

/** The longest window the settings allow, the horizon of the history. */
const SWAP_HISTORY_KEEP_MS = MEM_GATE_SWAP_GROWTH_MIN_RANGE.max * 60_000;

export interface SwapHistory {
  /** Takes the swap readings of the samples not seen yet. */
  observe(samples: readonly MemSample[]): void;
  points(): readonly SwapPoint[];
}

/**
 * The swap readings of the last hour, fed from the memory signal's samples.
 *
 * The signal keeps 180 s only (`mem-signal.ts`), too short for a 15-minute
 * growth, so the gate keeps its own list of `{at, swapUsedMB}`: one point per
 * sample, at most 360 an hour on the 10 s beat. In memory only: after a restart
 * the growth starts again from the samples the signal parked on disk, and until
 * the window fills it reads less growth, never more.
 */
export function createSwapHistory(): SwapHistory {
  const list: SwapPoint[] = [];
  return {
    observe(samples) {
      const lastAt = list.at(-1)?.at ?? -Infinity;
      for (const s of samples) {
        if (s.at > lastAt && s.swapUsedMB != null && Number.isFinite(s.swapUsedMB)) list.push({ at: s.at, usedMB: s.swapUsedMB });
      }
      const newest = list.at(-1)?.at;
      if (newest != null) while (list.length && list[0]!.at < newest - SWAP_HISTORY_KEEP_MS) list.shift();
    },
    points: () => list,
  };
}

/**
 * The gate on the memory signal's NEWEST sample, if it is at most
 * `MEM_SAMPLE_GAP_MS` old: the same freshness rule `heldMemory` applies. No
 * fresh sample = open, and the memory floor's own warm-up already speaks then.
 * `history` gives the swap growth; without it the samples themselves do (180 s).
 */
export function macMemoryPressureFromSamples(
  samples: readonly MemSample[],
  now: number,
  platform: NodeJS.Platform,
  totalRamBytes: number | null,
  thresholds: MacMemoryPressureThresholds = DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS,
  history?: SwapHistory,
): MacMemoryPressureVerdict | null {
  const last = samples.at(-1);
  if (!last || last.at > now || now - last.at > MEM_SAMPLE_GAP_MS) return null;
  let points: readonly SwapPoint[];
  if (history) {
    history.observe(samples);
    points = history.points();
  } else {
    points = samples.flatMap((s) => (s.swapUsedMB != null ? [{ at: s.at, usedMB: s.swapUsedMB }] : []));
  }
  return macMemoryPressureVerdict({
    platform,
    swapUsedMB: last.swapUsedMB,
    swapTotalMB: last.swapTotalMB,
    swapGrowthMB: swapGrowthMB(points, thresholds.swapGrowthMin * 60_000),
    compressorPages: last.compressorPages,
    pageSize: last.pageSize,
    totalRamBytes,
    pressureLevel: last.pressureLevel ?? null,
    availMB: last.availGB != null ? last.availGB * 1000 ** 3 / 1024 ** 2 : null,
  }, thresholds);
}
