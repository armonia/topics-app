/**
 * WHAT IS INSIDE THE FOOTPRINT, WRITTEN DOWN WHILE IT GROWS.
 *
 * On 2026-12-04 this process went from 0.6 GB to 4.7 GB in 13 seconds after a
 * restart, then grew about 1.3 GB every 10 minutes for two and a half hours, up
 * to 30 GB, with the machine swapping and the loop stalling 10 to 30 seconds at
 * a time. The `[LAG]` lines measured the footprint and nothing of what it was
 * made of, and the growth was gone at the next restart, so no heap snapshot was
 * ever taken of it. A footprint without a breakdown cannot name a culprit:
 * JS objects, the engine's off-heap memory and native buffers each point to a
 * different part of the code.
 *
 * So the process takes its own census, once per threshold it crosses (1, 2, 4, 8,
 * 16 GB): JS heap size, the memory JSC accounts outside the heap (strings and
 * buffers it does not own), the share of the footprint neither of them explains
 * (native allocations), and the object types that dominate the heap by count.
 * The next growth leaves its breakdown in the log, without anybody watching.
 *
 * COST. The footprint read is one syscall a minute. `heapStats()` walks the
 * heap to count types: about 100 ms for six million objects, measured, so a
 * few seconds on a heap of several GB, paid at most four times per process. A
 * full heap snapshot is not taken on purpose: it would serialize a multi-GB
 * heap into a string of the same order, on a machine already in swap.
 */

/** Footprints (MB) at which a census is written, each once per process. */
export const HEAP_CENSUS_STEPS_MB = [1024, 2048, 4096, 8192, 16384] as const;

/** How often the footprint is read to see whether a step was crossed. */
export const HEAP_CENSUS_TICK_MS = 60_000;

/** How many object types the census line names. */
export const HEAP_CENSUS_TOP_TYPES = 12;

/** The part of `bun:jsc`'s `heapStats()` the census reads. */
export interface HeapCensusStats {
  heapSize: number;
  extraMemorySize: number;
  objectCount: number;
  protectedObjectCount: number;
  objectTypeCounts: Record<string, number>;
}

const MB = 1024 * 1024;

/**
 * One log line. `native` is what the footprint holds beyond the JS heap and
 * JSC's extra memory: when that is the big number, the leak is in buffers or
 * native code, not in JS objects, and the type counts are a red herring.
 */
export function heapCensusLine(input: {
  now: Date;
  stepMB: number;
  footprintMB: number;
  stats: HeapCensusStats;
  topTypes?: number;
}): string {
  const heapMB = input.stats.heapSize / MB;
  const extraMB = input.stats.extraMemorySize / MB;
  const nativeMB = Math.max(0, input.footprintMB - heapMB - extraMB);
  const top = Object.entries(input.stats.objectTypeCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, input.topTypes ?? HEAP_CENSUS_TOP_TYPES)
    .map(([type, count]) => `${type}:${count}`)
    .join(",");
  return (
    `${input.now.toISOString()} [heap-census] crossed=${input.stepMB}MB footprint=${Math.round(input.footprintMB)}MB` +
    ` jsHeap=${Math.round(heapMB)}MB extra=${Math.round(extraMB)}MB native=${Math.round(nativeMB)}MB` +
    ` objects=${input.stats.objectCount} protected=${input.stats.protectedObjectCount} top=${top}`
  );
}

/**
 * Which steps a footprint has crossed that were not logged yet, smallest first.
 * A jump straight past several steps logs one census (the highest), not one per
 * step: the breakdown is the same object, taken once.
 */
export function stepsCrossed(footprintMB: number, done: ReadonlySet<number>): number[] {
  return HEAP_CENSUS_STEPS_MB.filter((step) => footprintMB >= step && !done.has(step));
}

/** Starts the census. Returns the timer so the shutdown path can clear it. */
export function startHeapCensus(deps: {
  log: (line: string) => void;
  readFootprintMB: () => number | null;
  stats?: () => HeapCensusStats;
  tickMs?: number;
  now?: () => Date;
}): ReturnType<typeof setInterval> {
  const now = deps.now ?? (() => new Date());
  const stats = deps.stats ?? (() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:jsc loaded lazily: only a crossed step pays for it
    const { heapStats } = require("bun:jsc") as typeof import("bun:jsc");
    return heapStats() as HeapCensusStats;
  });
  const done = new Set<number>();
  const timer = setInterval(() => {
    const footprintMB = deps.readFootprintMB();
    if (footprintMB === null) return;
    const crossed = stepsCrossed(footprintMB, done);
    if (crossed.length === 0) return;
    for (const step of crossed) done.add(step);
    try {
      deps.log(heapCensusLine({ now: now(), stepMB: crossed[crossed.length - 1]!, footprintMB, stats: stats() }));
    } catch (err) {
      deps.log(`[heap-census] could not read the heap: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, deps.tickMs ?? HEAP_CENSUS_TICK_MS);
  timer.unref?.();
  return timer;
}
