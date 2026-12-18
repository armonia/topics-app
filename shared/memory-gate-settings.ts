/**
 * The macOS memory-pressure gate's thresholds, machine preferences stored in
 * `app_settings`. A null column means "never touched" and resolves to the
 * default below.
 *
 * The gate closes admissions when ANY of the three is crossed, swap only
 * together with a sign that the machine is short now (see
 * `server/services/mac-memory-pressure-gate.ts`). Off macOS they are ignored.
 */

/**
 * Swap used, as a percentage of the swap macOS has allocated, ABOVE which
 * nothing is admitted - only while the machine is also short now (free pages
 * under `DEFAULT_MEM_GATE_SWAP_FREE_MB`, or the kernel level crossed). 100 = never.
 */
export const DEFAULT_MEM_GATE_SWAP_PCT = 60;
export const MEM_GATE_SWAP_PCT_RANGE = { min: 1, max: 100 } as const;

/**
 * `vm_stat` "Pages free", MB, UNDER which high swap closes admissions. The
 * 18/12/2026 16:40 crisis read 110-830 MB free. 0 = high swap closes only with
 * the kernel level crossed.
 */
export const DEFAULT_MEM_GATE_SWAP_FREE_MB = 1024;
export const MEM_GATE_SWAP_FREE_MB_RANGE = { min: 0, max: 65536 } as const;

/**
 * Physical RAM held by the compressor, as a percentage of total RAM, ABOVE
 * which nothing is admitted. 100 = never. 25, not 20: the developer's Mac sits
 * at 19-25% in ordinary use; the 16:40 crisis read 26.6%.
 */
export const DEFAULT_MEM_GATE_COMPRESSOR_PCT = 25;
export const MEM_GATE_COMPRESSOR_PCT_RANGE = { min: 1, max: 100 } as const;

/**
 * `kern.memorystatus_vm_pressure_level` AT OR ABOVE which nothing is admitted.
 * The kernel answers 1 (normal), 2 (warn) or 4 (critical); 5 = never.
 */
export const DEFAULT_MEM_GATE_PRESSURE_LEVEL = 2;
export const MEM_GATE_PRESSURE_LEVEL_RANGE = { min: 2, max: 5 } as const;
