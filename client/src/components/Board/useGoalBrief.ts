/** The written intent of the open version. The board's view of the plan leaves the texts out: they are read when a version is opened. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PlanTree } from '../../../../shared/plan';
import { req } from '../../lib/board';
import { goalBrief } from './goalDossier';
import type { Goal } from './goals';

export type BriefField = 'expectedResult' | 'completionCriteria';

export function useGoalBrief(goal: Pick<Goal, 'key' | 'projectId'>) {
  const { key, projectId } = goal;
  const [tree, setTree] = useState<PlanTree | null>(null);
  const [failed, setFailed] = useState(false);
  const read = useCallback(() => req<PlanTree>(`/plan?projectId=${encodeURIComponent(projectId)}`), [projectId]);
  useEffect(() => {
    let current = true;
    read().then(
      (next) => { if (current) { setTree(next); setFailed(false); } },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [read]);
  const load = async () => {
    try {
      setTree(await read());
      setFailed(false);
    } catch { setFailed(true); }
  };
  const rows = useMemo(() => (tree ? goalBrief(tree, { key, projectId }) : null), [tree, key, projectId]);
  const save = async (milestoneId: string, field: BriefField, value: string): Promise<boolean> => {
    try {
      await req(`/plan/milestones/${milestoneId}`, { method: 'PATCH', body: JSON.stringify({ [field]: value || null }) });
      await load();
      return true;
    } catch { return false; }
  };
  return { rows, failed, load, save };
}
