/**
 * MOVING A PROCESS TO THE EFFICIENCY CORES AND BACK, for the heat ladder.
 *
 * Written down before it is slowed, so a restart can undo it. Undone only on the
 * same process (a pid is recycled) and on its whole tree: what it started while
 * slowed was born slow and stays so by itself.
 */
import type { LedgerPidRef, SwapFreezeLedger } from "../services/swap-freeze-ledger";

export interface HeatPriorityDeps {
  ledger: Pick<SwapFreezeLedger, "slow" | "unslow" | "snapshot">;
  /** pid → `ps` start time; null when `ps` did not answer. */
  startTimes: (pids: number[]) => Promise<Map<number, string> | null>;
  slow: (pid: number) => void;
  speedUpTree: (pid: number) => Promise<unknown>;
}

export function createHeatPriority(deps: HeatPriorityDeps) {
  const written = (pid: number): LedgerPidRef | undefined => deps.ledger.snapshot().slowed?.find((p) => p.pid === pid);
  return async (pid: number, on: boolean): Promise<void> => {
    const ref = on ? undefined : written(pid);
    if (!on && !ref) return;
    const now = await deps.startTimes([pid]).catch(() => null);
    if (on) {
      const lstart = now?.get(pid);
      // No identity, nothing to undo it by after a restart: left where it is.
      if (!lstart) return;
      deps.ledger.slow({ pid, lstart });
      deps.slow(pid);
      return;
    }
    // `ps` said nothing: the line stays, for the next boot to try.
    if (now === null) return;
    if (now.get(pid) === ref!.lstart) await deps.speedUpTree(pid);
    deps.ledger.unslow(pid);
  };
}
