/** The consumption tree of the machine, or one session's branch, read while its surface is on screen. */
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
}

export function useConsumptionTree(session: string | null, shown: boolean): TreeReads {
  const [state, dispatch] = useReducer(treeReducer, session !== null, emptyTree);
  const [status, setStatus] = useState({ failing: false, read: false });
  useEffect(() => {
    if (!shown) return;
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
      setStatus((was) => ({ failing: answer === null, read: was.read || answer !== null }));
    };
    void load(true);
    const stop = startVisibleInterval(() => { void load(true); }, POLL_MS);
    return () => { alive = false; clearTimeout(second); stop(); };
  }, [session, shown]);
  return { state, dispatch, ...status };
}
