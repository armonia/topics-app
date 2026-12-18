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
 *  - swap used over `swapPct` of the swap allocated (`sysctl vm.swapusage`),
 *    AND the machine short right now: free pages under `swapFreeMB`
 *    (`vm_stat`, "Pages free") or the kernel's level at `pressureLevel`;
 *  - RAM held by the compressor over `compressorPct` of total RAM
 *    (`vm_stat`, "Pages occupied by compressor", the PHYSICAL pages);
 *  - the kernel's pressure level at or above `pressureLevel`
 *    (`sysctl kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical).
 *
 * WHY SWAP IS NOT ENOUGH ALONE. Measured on the same Mac at 18/12/2026 17:06
 * with nothing in crisis (kernel level 1, `memory_pressure` 62% free): swap at
 * 2500/4096 MB, 61%, still for the 48 s of samples. macOS gives swap back only
 * when the pages are read again, and the allocated total moves (4 GB then, 6 GB
 * at 16:40), so a share alone stays over 60% for hours of ordinary use with
 * nothing to empty it. Swap that is high AND a machine out of free pages is the
 * 16:40 picture; swap that is high on a machine with room is old debt.
 *
 * WHY 25% OF RAM FOR THE COMPRESSOR. The same Mac sits at 19-25% compressed in
 * ordinary use (24.5% at 17:06, level 1); 20% closed the gate on a calm
 * machine. The 16:40 crisis read 8.5/32 GB, 26.6%, and the 10/09 freeze 29%.
 *
 * Pure over one reading: the probe lives in `dispatch-capacity.ts` (`probeVm`),
 * the thresholds in the settings (`shared/memory-gate-settings.ts`). Off macOS
 * it never closes: the thresholds are calibrated on the macOS compressor and
 * swap file, and a Linux box is judged by its own cgroup reading.
 */

import {
  DEFAULT_MEM_GATE_COMPRESSOR_PCT,
  DEFAULT_MEM_GATE_PRESSURE_LEVEL,
  DEFAULT_MEM_GATE_SWAP_FREE_MB,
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
  /**
   * `vm_stat` "Pages free" in MB, or `null` when unreadable (and on samples
   * parked by an older server). With `null` the swap check needs the kernel level.
   */
  freeMB: number | null;
}

export interface MacMemoryPressureThresholds {
  /** Percent of the allocated swap; the gate closes ABOVE it, with the machine short (`swapFreeMB` or `pressureLevel`). */
  swapPct: number;
  /** Free pages, MB, UNDER which high swap closes the gate. 0 = only the kernel level backs the swap check. */
  swapFreeMB: number;
  /** Percent of total RAM; the gate closes ABOVE it. */
  compressorPct: number;
  /** The gate closes AT OR ABOVE this level. */
  pressureLevel: number;
}

export const DEFAULT_MAC_MEMORY_PRESSURE_THRESHOLDS: MacMemoryPressureThresholds = {
  swapPct: DEFAULT_MEM_GATE_SWAP_PCT,
  swapFreeMB: DEFAULT_MEM_GATE_SWAP_FREE_MB,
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
    const freeShort = r.freeMB != null && r.freeMB < t.swapFreeMB;
    const kernelShort = r.pressureLevel != null && r.pressureLevel >= t.pressureLevel;
    if (share > t.swapPct && (freeShort || kernelShort)) {
      const why = freeShort
        ? `e solo ${Math.round(r.freeMB!)} MB liberi, sotto i ${t.swapFreeMB}`
        : `e il kernel a livello ${r.pressureLevel}`;
      return {
        cause: "swap",
        reason: `Memoria sotto pressione (swap): ${gb(r.swapUsedMB / 1024)} GB di swap usati su ${gb(r.swapTotalMB / 1024)}, ` +
          `il ${pct(share)}, sopra la soglia del ${pct(t.swapPct)}, ${why}. ${TAIL}`,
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
    freeMB: last.freeMB ?? null,
  }, thresholds);
}
