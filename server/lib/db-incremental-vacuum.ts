/**
 * GIVING FREE PAGES BACK TO THE DISK, WHILE NOBODY IS WORKING.
 *
 * With `auto_vacuum = INCREMENTAL` (new databases are born that way, older ones
 * are converted once by `scripts/enable-incremental-vacuum.ts`), pages freed by
 * a DELETE stay on the freelist until `PRAGMA incremental_vacuum(N)` moves
 * pages from the end of the file into those holes and truncates the file.
 *
 * WHY IN STEPS, AND ONLY AT REST. `bun:sqlite` is synchronous: a step blocks
 * the event loop for as long as it runs, and holds the write lock. Measured on
 * a synthetic database (3 KB rows, WAL): 512 pages take 3-5 ms, 1,024 up to
 * 20 ms. So a step is 512 pages, the loop yields between steps, and a round
 * stops at 16,384 pages (64 MB at 4 KB pages): a large DELETE is given back
 * over several rounds instead of in one long stall. Before EVERY step the round
 * asks the restart gate's own predicate (`whatIsStillWorking` in server.ts):
 * if it would hold a restart, it holds this too, and a turn that starts in the
 * middle of a round stops it at the next step.
 *
 * AND NOT WHILE THE MACHINE IS LOADED (16/12/2026, the [LAG] lines at load1
 * 6-63 after the quota Worker deploy). "Nobody is working" was asked of this
 * server only, while the other processes kept every core busy. Under that
 * contention each round paid the restart gate's census before every step and
 * then steps that took far longer than the 3-5 ms measured at rest, all on the
 * event loop, for pages that are only disk. So a round does nothing (not even
 * the census) while load1 per core is above `INCREMENTAL_VACUUM_MAX_LOAD`, and
 * a step that still runs slow ends the round: the pages wait ten minutes.
 */
import os from "node:os";
import type { Database } from "bun:sqlite";

/** How often a round runs. Free pages are not urgent: they are only disk. */
export const INCREMENTAL_VACUUM_EVERY_MS = 10 * 60_000;
/** Pages released per `incremental_vacuum` call. */
export const INCREMENTAL_VACUUM_STEP_PAGES = 512;
/** Pages released per round, at most. */
export const INCREMENTAL_VACUUM_MAX_PAGES = 16_384;

/** load1 per core above which a round is skipped: the cores are someone else's. */
export const INCREMENTAL_VACUUM_MAX_LOAD = 1;
/** A step slower than this ends the round: at rest one takes 3-5 ms. */
export const INCREMENTAL_VACUUM_SLOW_STEP_MS = 50;

/** load1 divided by the cores: 1 means every core has one runnable task. */
export function loadPerCore(): number {
  const cores = Math.max(1, os.cpus().length);
  return (os.loadavg()[0] ?? 0) / cores;
}

/** `PRAGMA auto_vacuum` value for INCREMENTAL. */
const AUTO_VACUUM_INCREMENTAL = 2;

export interface IncrementalVacuumDeps {
  db: Database;
  /** What is still working, or null at rest: the restart gate's predicate. */
  busy: () => string | null | Promise<string | null>;
  log?: (line: string) => void;
  stepPages?: number;
  maxPages?: number;
  /** load1 per core, read once before the round (default `loadPerCore`). */
  load?: () => number;
  maxLoad?: number;
  slowStepMs?: number;
  /** Milliseconds clock for the step timing (default `performance.now`). */
  clock?: () => number;
}

export type IncrementalVacuumOutcome =
  | { action: "skipped"; reason: string }
  | { action: "vacuumed"; pages: number; remaining: number; stoppedBy: string | null };

function readSetting(db: Database, name: string): number {
  return Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0];
}

/** One round. Returns what it did, so the test checks the decision. */
export async function runIncrementalVacuum(deps: IncrementalVacuumDeps): Promise<IncrementalVacuumOutcome> {
  const { db } = deps;
  const stepPages = deps.stepPages ?? INCREMENTAL_VACUUM_STEP_PAGES;
  const maxPages = deps.maxPages ?? INCREMENTAL_VACUUM_MAX_PAGES;
  const maxLoad = deps.maxLoad ?? INCREMENTAL_VACUUM_MAX_LOAD;
  const slowStepMs = deps.slowStepMs ?? INCREMENTAL_VACUUM_SLOW_STEP_MS;
  const clock = deps.clock ?? (() => performance.now());

  // First, before any query and before the census: a loaded machine is a reason
  // on its own, and the cheapest answer is the one that reads nothing.
  const load = (deps.load ?? loadPerCore)();
  if (load > maxLoad) return { action: "skipped", reason: `load ${load.toFixed(2)} per core > ${maxLoad}` };

  const mode = readSetting(db, "auto_vacuum");
  if (mode !== AUTO_VACUUM_INCREMENTAL) return { action: "skipped", reason: `auto_vacuum is ${mode}, not INCREMENTAL` };
  let free = readSetting(db, "freelist_count");
  if (free === 0) return { action: "skipped", reason: "no free pages" };

  let released = 0;
  let stoppedBy: string | null = null;
  while (free > 0 && released < maxPages) {
    const holder = await deps.busy();
    if (holder) {
      stoppedBy = holder;
      break;
    }
    const startedAt = clock();
    db.run(`PRAGMA incremental_vacuum(${Math.min(stepPages, maxPages - released)})`);
    const stepMs = clock() - startedAt;
    const after = readSetting(db, "freelist_count");
    // A step that released nothing would loop forever.
    if (after >= free) break;
    released += free - after;
    free = after;
    // The machine got busy under the round: what was released stays released,
    // the rest waits for the next round instead of stalling the loop again.
    if (stepMs > slowStepMs) {
      stoppedBy = `slow step ${Math.round(stepMs)} ms`;
      break;
    }
    // Let the requests queued behind this step run before the next one.
    await new Promise((r) => setTimeout(r, 0));
  }

  if (released === 0 && stoppedBy) return { action: "skipped", reason: stoppedBy };
  if (released > 0) {
    deps.log?.(`[incremental-vacuum] released ${released} pages, ${free} still free${stoppedBy ? ` (stopped: ${stoppedBy})` : ""}`);
  }
  return { action: "vacuumed", pages: released, remaining: free, stoppedBy };
}
