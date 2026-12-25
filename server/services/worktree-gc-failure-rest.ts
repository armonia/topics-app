/**
 * Rows whose removal failed MAX_FAILED_PASSES passes running are left alone
 * for FAILED_PASS_REST_MS, said once in the log, then retried: a node never restarts.
 */
import type { WorktreeGcDeps as SweepDeps } from "./worktree-gc";

const MAX_FAILED_PASSES = 3;
const FAILED_PASS_REST_MS = 6 * 3600_000;

export function createFailureRest(now: () => number = Date.now) {
  const failedPasses = new Map<string, { n: number; lastAt: number }>();

  /** The row is resting after MAX_FAILED_PASSES failures; a rest that is over clears it. */
  const resting = (id: string): boolean => {
    const f = failedPasses.get(id);
    if (!f || f.n < MAX_FAILED_PASSES) return false;
    if (now() - f.lastAt < FAILED_PASS_REST_MS) return true;
    failedPasses.delete(id);
    return false;
  };

  /** Counts consecutive failed passes per row; a success clears the count. */
  const tracked = (id: string, ok: boolean): boolean => {
    if (ok) failedPasses.delete(id);
    else {
      const n = (failedPasses.get(id)?.n ?? 0) + 1;
      failedPasses.set(id, { n, lastAt: now() });
      if (n === MAX_FAILED_PASSES) console.warn(`[worktree-gc] ${id}: ${n} passes failed in a row, left alone for ${FAILED_PASS_REST_MS / 3600_000} h`);
    }
    return ok;
  };

  /** Wraps the removing effects so a row that keeps failing is counted, then left alone (see `resting`). */
  function withFailureCount(d: SweepDeps): SweepDeps {
    const guard = async (id: string, run: () => Promise<boolean>): Promise<boolean> => {
      try { return tracked(id, await run()); } catch (err) { tracked(id, false); throw err; }
    };
    return {
      ...d,
      reap: (id) => guard(id, () => d.reap(id)),
      freeCheckout: d.freeCheckout ? (id) => guard(id, () => d.freeCheckout!(id)) : undefined,
      abandon: d.abandon ? (taskId, wt, reason) => guard(wt.id, () => d.abandon!(taskId, wt, reason)) : undefined,
      unbind: d.unbind ? (taskId, wt, reason, landed) => guard(wt.id, () => d.unbind!(taskId, wt, reason, landed)) : undefined,
    };
  }

  return { resting, withFailureCount };
}
