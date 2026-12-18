/**
 * THE macOS MEMORY-PRESSURE GATE: three readings that close admissions even
 * when the "available memory" figure says there is room.
 *
 * WHY. On 18/12/2026 at 16:40 Beeper and Discord would not open on the
 * developer's Mac: 31 GB used of 32, 110-830 MB free, 8.5 GB compressed, swap
 * at 4.7 GB of 6, the CPU 60% idle, and the dispatcher kept starting cards.
 * Under compression and swap the reclaimable-page figures stay high, so a floor
 * that reads them alone sees room that is not there. The kernel's own signs
 * are read instead, and any ONE of them closes the gate:
 *
 *  - swap used over `swapPct` of the swap allocated (`sysctl vm.swapusage`);
 *  - RAM held by the compressor over `compressorPct` of total RAM
 *    (`vm_stat`, "Pages occupied by compressor", the PHYSICAL pages);
 *  - the kernel's pressure level at or above `pressureLevel`
 *    (`sysctl kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical).
 *
 * Pure over one reading: the probe lives in `dispatch-capacity.ts` (`probeVm`),
 * the thresholds in the settings (`shared/memory-gate-settings.ts`). Off macOS
 * it never closes: the thresholds are calibrated on the macOS compressor and
 * swap file, and a Linux box is judged by its own cgroup reading.
 */

import {
  DEFAULT_MEM_GATE_COMPRESSOR_PCT,
  DEFAULT_MEM_GATE_PRESSURE_LEVEL,
  DEFAULT_MEM_GATE_SWAP_PCT,
} from "../../shared/memory-gate-settings";
import { MEM_SAMPLE_GAP_MS, type MemSample } from "./mem-signal";

export interface MacMemoryPressureReading {
  platform: NodeJS.Platform;
  swapUsedMB: number | null;
  swapTotalMB: number | null;
  compressorPages: number | null;
  pageSize: number | null;
  /** `os.totalmem()`, bytes. */
  totalRamBytes: number | null;
  /** `kern.memorystatus_vm_pressure_level`, or `null` when unreadable. */
  pressureLevel: number | null;
}

export interface MacMemoryPressureThresholds {
  /** Percent of the allocated swap; the gate closes ABOVE it. */
  swapPct: number;
  /** Percent of total RAM; the gate closes ABOVE it. */
  compressorPct: number;
  /** The gate closes AT OR ABOVE this level. */
  pressureLevel: number;
}

export const DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS: MacMemoryPressureThresholds = {
  swapPct: DEFAULT_MEM_GATE_SWAP_PCT,
  compressorPct: DEFAULT_MEM_GATE_COMPRESSOR_PCT,
  pressureLevel: DEFAULT_MEM_GATE_PRESSURE_LEVEL,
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

  if (r.swapUsedMB != null && r.swapTotalMB != null && r.swapTotalMB > 0) {
    const share = (r.swapUsedMB / r.swapTotalMB) * 100;
    if (share > t.swapPct) {
      return {
        cause: "swap",
        reason: `Memoria sotto pressione (swap): ${gb(r.swapUsedMB / 1024)} GB di swap usati su ${gb(r.swapTotalMB / 1024)}, ` +
          `il ${pct(share)}, sopra la soglia del ${pct(t.swapPct)}. ${TAIL}`,
      };
    }
  }

  if (r.compressorPages != null && r.pageSize != null && r.totalRamBytes != null && r.totalRamBytes > 0) {
    const bytes = r.compressorPages * r.pageSize;
    const share = (bytes / r.totalRamBytes) * 100;
    if (share > t.compressorPct) {
      return {
        cause: "compressor",
        reason: `Memoria sotto pressione (compressione): ${gb(bytes / 1024 ** 3)} GB compressi su ${gb(r.totalRamBytes / 1024 ** 3)} di RAM, ` +
          `il ${pct(share)}, sopra la soglia del ${pct(t.compressorPct)}. ${TAIL}`,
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

/** `sysctl -n kern.memorystatus_vm_pressure_level`: one integer, `null` otherwise. */
export function parsePressureLevel(out: string): number | null {
  const m = /^\s*(\d+)\s*$/.exec(out);
  return m ? Number(m[1]) : null;
}

/**
 * The gate on the memory signal's NEWEST sample, if it is at most
 * `MEM_SAMPLE_GAP_MS` old: the same freshness rule `heldMemory` applies. No
 * fresh sample = open, and the memory floor's own warm-up already speaks then.
 */
export function macMemoryPressureFromSamples(
  samples: readonly MemSample[],
  now: number,
  platform: NodeJS.Platform,
  totalRamBytes: number | null,
  thresholds: MacMemoryPressureThresholds = DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS,
): MacMemoryPressureVerdict | null {
  const last = samples.at(-1);
  if (!last || last.at > now || now - last.at > MEM_SAMPLE_GAP_MS) return null;
  return macMemoryPressureVerdict({
    platform,
    swapUsedMB: last.swapUsedMB,
    swapTotalMB: last.swapTotalMB,
    compressorPages: last.compressorPages,
    pageSize: last.pageSize,
    totalRamBytes,
    pressureLevel: last.pressureLevel ?? null,
  }, thresholds);
}
