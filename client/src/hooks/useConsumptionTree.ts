/** The consumption tree of the machine, or one session's branch, read while the page shows it. */
import { useEffect, useReducer, useState, type Dispatch } from 'react';
import { emptyTree, readTree, treeReducer, type TreeAction, type TreeState } from '../lib/consumptionTree';
import { apiFetch } from '../lib/shell/net';
import { startVisibleInterval } from '../state/documentVisibility';

const POLL_MS = 4_000;
/** CPU is a difference between two readings: after a pause the first has none, and the second is asked for at once. */
const SECOND_READ_MS = 1_200;

export interface TreeReads {
  state: TreeState;
  dispatch: Dispatch<TreeAction>;
  /** The last read failed; the last good answer stays. */
  failing: boolean;
  /** An answer with its CPU has come, even an empty one. */
  read: boolean;
  /** Points the rows add up to past the measured total: two counters read a moment apart. */
  over: number;
}

export function useConsumptionTree(session: string | null): TreeReads {
  const [state, dispatch] = useReducer(treeReducer, session !== null, emptyTree);
  const [status, setStatus] = useState({ failing: false, read: false, over: 0 });
  useEffect(() => {
    let alive = true;
    let second: ReturnType<typeof setTimeout> | undefined;
    const path = `/api/usage/consumption/tree${session === null ? '' : `?session=${encodeURIComponent(session)}`}`;
    const load = async (again: boolean) => {
      let answer: ReturnType<typeof readTree> = null;
      try {
        const r = await apiFetch(path);
        if (r.ok) answer = readTree(await r.json());
      } catch { /* the band says the read failed */ }
      if (!alive) return;
      if (answer && answer.windowS === null && answer.root) {
        if (again) second = setTimeout(() => { void load(false); }, SECOND_READ_MS);
        return;
      }
      if (answer) dispatch({ type: 'read', root: answer.root });
      setStatus((was) => ({ failing: answer === null, read: was.read || answer !== null, over: answer ? answer.overPct ?? 0 : was.over }));
    };
    void load(true);
    const stop = startVisibleInterval(() => { void load(true); }, POLL_MS);
    return () => { alive = false; clearTimeout(second); stop(); };
  }, [session]);
  return { state, dispatch, ...status };
}
