/**
 * The macOS memory-pressure gate's thresholds, machine preferences stored in
 * `app_settings`. A null column means "never touched" and resolves to the
 * default below.
 *
 * The gate closes admissions when ANY of the three holds (see
 * `server/services/mac-memory-pressure-gate.ts`): the kernel's level crossed;
 * available memory short AND the compressor high; swap GROWING. A high but still swap
 * never closes it alone. Off macOS they are ignored.
 */

/**
 * `kern.memorystatus_vm_pressure_level` AT OR ABOVE which nothing is admitted.
 * The kernel answers 1 (normal), 2 (warn) or 4 (critical); 5 = never.
 */
export const DEFAULT_MEM_GATE_PRESSURE_LEVEL = 2;
export const MEM_GATE_PRESSURE_LEVEL_RANGE = { min: 2, max: 5 } as const;

/**
 * Available memory (free + speculative + purgeable + file-backed pages), MB,
 * UNDER which a high compressor closes admissions. NOT "Pages free" alone:
 * macOS keeps that near zero on a healthy Mac (70 MB free with 8.6 GB
 * available, 20/12/2026). 0 = the compressor never closes.
 */
export const DEFAULT_MEM_GATE_FREE_MB = 1024;
export const MEM_GATE_FREE_MB_RANGE = { min: 0, max: 65536 } as const;

/**
 * Physical RAM held by the compressor, as a percentage of total RAM, ABOVE
 * which nothing is admitted - only together with available memory under
 * `DEFAULT_MEM_GATE_FREE_MB`. 100 = never.
 */
export const DEFAULT_MEM_GATE_COMPRESSOR_PCT = 20;
export const MEM_GATE_COMPRESSOR_PCT_RANGE = { min: 1, max: 100 } as const;

/**
 * Swap used GROWN by more than this many MB over the last
 * `DEFAULT_MEM_GATE_SWAP_GROWTH_MIN` minutes closes admissions. macOS gives swap
 * back only when the pages are read again, so a high share alone is old debt;
 * growth is the machine paging out now.
 */
export const DEFAULT_MEM_GATE_SWAP_GROWTH_MB = 1024;
export const MEM_GATE_SWAP_GROWTH_MB_RANGE = { min: 1, max: 65536 } as const;

/** The window, in minutes, over which swap growth is measured. */
export const DEFAULT_MEM_GATE_SWAP_GROWTH_MIN = 15;
export const MEM_GATE_SWAP_GROWTH_MIN_RANGE = { min: 1, max: 60 } as const;
