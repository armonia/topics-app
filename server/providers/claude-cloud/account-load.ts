/** How many sessions each account carries right now, for the choice of the next one (`usage/cloud-pace.ts`). */
import { YOUNG_SESSION_MS } from "../../usage/cloud-pace";

interface LoadedRun { account?: string; startedAt?: number; done?: boolean; finished?: boolean; refused?: string }

export function createAccountLoad(deps: {
  now: () => number;
  /** Sessions on disk: after a restart they are not in `runs` until somebody reads them. */
  persisted: () => Record<string, { account?: string; startedAt?: number; delivered?: boolean }>;
  runs: Map<string, LoadedRun>;
}) {
  /** Launches chosen and not yet registered: the next choice counts them. */
  const pending = new Map<string, number>();
  return {
    /** Sessions alive on an account (in flight and persisted included), and how many of them are young. */
    of(account: string): { live: number; young: number } {
      const persisted = deps.persisted();
      let live = pending.get(account) ?? 0;
      let young = live;
      for (const sid of new Set([...Object.keys(persisted), ...deps.runs.keys()])) {
        const run = deps.runs.get(sid);
        if ((run?.account ?? persisted[sid]?.account) !== account || run?.done || run?.finished || run?.refused || persisted[sid]?.delivered) continue;
        live++;
        const startedAt = run?.startedAt ?? persisted[sid]?.startedAt;
        if (startedAt !== undefined && deps.now() - startedAt < YOUNG_SESSION_MS) young++;
      }
      return { live, young };
    },
    /** Count a launch in flight on the account; call the returned function once it is registered or failed. */
    reserve(account: string): () => void {
      pending.set(account, (pending.get(account) ?? 0) + 1);
      return () => { pending.set(account, (pending.get(account) ?? 1) - 1); };
    },
  };
}
