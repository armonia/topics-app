/** What does not add up in the agents' own setup, from the server's check. */
import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/shell/net';
import type { HealthProblem } from '../../../../shared/agents-health';

export function useAgentsHealth(): HealthProblem[] {
  const [problems, setProblems] = useState<HealthProblem[]>([]);
  useEffect(() => {
    let alive = true;
    void apiFetch('/api/system/agents-health', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { problems?: HealthProblem[] } | null) => { if (alive && body?.problems) setProblems(body.problems); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return problems;
}
