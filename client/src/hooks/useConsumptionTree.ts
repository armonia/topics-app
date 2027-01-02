/** The consumption tree of the machine, or one session's branch, read while its surface is on screen. */
import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch } from 'react';
import { emptyTree, readTree, treeReducer, type TreeAction, type TreeState } from '../lib/consumptionTree';
import { apiFetch } from '../lib/shell/net';
import { readWeights, withWeights } from '../lib/projectWeight';
import { startVisibleInterval } from '../state/documentVisibility';

const POLL_MS = 4_000;
/** CPU is a difference between two readings: after a pause the first has none, and the next is asked for at once until one has it. */
const SECOND_READ_MS = 1_200;
/** The server weighs the projects every five minutes: once a minute is plenty. */
const WEIGH_MS = 60_000;

export interface TreeReads {
  state: TreeState;
  dispatch: Dispatch<TreeAction>;
  /** The last read failed; the last good answer stays. */
  failing: boolean;
  /** An answer with its CPU has come, even an empty one. */
  read: boolean;
  /** Asks again now, for «Retry». */
  reread: () => Promise<void>;
}

export function useConsumptionTree(session: string | null, shown: boolean): TreeReads {
  const [state, dispatch] = useReducer(treeReducer, session !== null, emptyTree);
  const [status, setStatus] = useState({ failing: false, read: false });
  const ask = useRef<() => Promise<void>>(async () => {});
  const reread = useCallback(() => ask.current(), []);
  useEffect(() => {
    if (!shown) return;
    let alive = true;
    let second: ReturnType<typeof setTimeout> | undefined;
    const path = `/api/usage/consumption/tree${session === null ? '' : `?session=${encodeURIComponent(session)}`}`;
    // The flags of the project rows, for the whole machine only. Asked aside: the tree never waits for them.
    let weights: ReturnType<typeof readWeights> = null;
    let weighedAt = 0;
    let last: ReturnType<typeof readTree> = null;
    const draw = () => { if (last) dispatch({ type: 'read', root: last.root && withWeights(last.root, weights) }); };
    const weigh = async () => {
      if (session !== null || Date.now() - weighedAt < WEIGH_MS) return;
      weighedAt = Date.now();
      try {
        const r = await apiFetch('/api/usage/project-weight');
        // A server without the report, or a failed read: no flag rather than a guess.
        weights = r.ok ? readWeights(await r.json()) : null;
      } catch { weights = null; }
      if (alive) draw();
    };
    const load = async () => {
      clearTimeout(second);
      void weigh();
      let answer: ReturnType<typeof readTree> = null;
      try {
        const r = await apiFetch(path);
        if (r.ok) answer = readTree(await r.json());
      } catch { /* the band says the read failed */ }
      if (!alive) return;
      if (answer && answer.windowS === null && answer.root) {
        second = setTimeout(() => { void load(); }, SECOND_READ_MS);
        return;
      }
      if (answer) { last = answer; draw(); }
      setStatus((was) => ({ failing: answer === null, read: was.read || answer !== null }));
    };
    ask.current = load;
    void load();
    const stop = startVisibleInterval(() => { void load(); }, POLL_MS);
    return () => { alive = false; clearTimeout(second); stop(); };
  }, [session, shown]);
  return { state, dispatch, ...status, reread };
}
