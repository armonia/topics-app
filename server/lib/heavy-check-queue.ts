/**
 * WHAT IS WAITING FOR A PLACE: the heavy-check queue as the board shows it.
 * Where a check runs is decided in `remote-check.ts`.
 */
import { freezableRuns } from "../services/budget-governor";

export interface CheckQueueSnapshot {
  /** Checks waiting for a gate slot right now. */
  waiting: number;
  /** Checks running right now. */
  running: number;
  /** Memory the waiting checks would take when they start, in MB (their card's measured peak). */
  waitingMemMB: number;
}

/** The queue as the board shows it. `peakOf` gives a card's measured peak in GB. */
export function checkQueueSnapshot(peakOf: (taskId: string) => number | null, runs = freezableRuns()): CheckQueueSnapshot {
  let waiting = 0, running = 0, mem = 0;
  for (const r of runs) {
    if (r.queued) {
      waiting += 1;
      mem += (r.taskId ? peakOf(r.taskId) ?? 0 : 0) * 1000;
    } else running += 1;
  }
  return { waiting, running, waitingMemMB: Math.round(mem) };
}
