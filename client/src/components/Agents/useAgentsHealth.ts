/** What does not add up in the agents' own setup, from the server's check. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReadSource, ReadState } from '../../lib/readState';
import { apiFetch } from '../../lib/shell/net';
import type { HealthProblem } from '../../../../shared/agents-health';

export function useAgentsHealth(): ReadSource & { problems: HealthProblem[] } {
  const [problems, setProblems] = useState<HealthProblem[]>([]);
  const [state, setState] = useState<ReadState>('reading');
  const alive = useRef(true);
  const read = useCallback(async () => {
    const body = await apiFetch('/api/system/agents-health', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() as Promise<{ problems?: HealthProblem[] } | null> : null))
      .catch(() => null);
    if (!alive.current) return;
    if (body?.problems) setProblems(body.problems);
    setState(body?.problems ? 'ok' : 'failed');
  }, []);
  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount: the state is set after the fetch resolves
    void read();
    return () => { alive.current = false; };
  }, [read]);
  const reread = useCallback(() => { setState('reading'); return read(); }, [read]);
  return { problems, state, reread };
}
