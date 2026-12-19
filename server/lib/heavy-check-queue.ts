/**
 * WHAT IS WAITING FOR A PLACE: the heavy-check queue as the board shows it.
 * Where a check runs is decided in `remote-check.ts`.
 */
import { freezableRuns } from "../services/budget-governor";
import { memoryWaiting } from "../services/review-checks-brakes";
import { MB_PER_GB } from "../../shared/card-live-weight";

export interface CheckQueueSnapshot {
  /** Checks waiting for a gate slot or for free memory (before their process exists) right now. */
  waiting: number;
  /** Checks running right now. */
  running: number;
  /** Memory the waiting checks would take when they start, in MB (their card's measured peak). */
  waitingMemMB: number;
}

/** The queue as the board shows it. `peakOf` gives a card's measured peak in GB. */
export function checkQueueSnapshot(
  peakOf: (taskId: string) => number | null,
  runs = freezableRuns(),
  held: { taskId?: string }[] = memoryWaiting(),
): CheckQueueSnapshot {
  let waiting = 0, running = 0, mem = 0;
  const price = (taskId?: string) => (taskId ? peakOf(taskId) ?? 0 : 0) * MB_PER_GB;
  for (const r of runs) {
    if (r.queued) {
      waiting += 1;
      mem += price(r.taskId);
    } else running += 1;
  }
  // Held by the memory gate: no process yet, so no registry entry.
  for (const h of held) {
    waiting += 1;
    mem += price(h.taskId);
  }
  return { waiting, running, waitingMemMB: Math.round(mem) };
}
