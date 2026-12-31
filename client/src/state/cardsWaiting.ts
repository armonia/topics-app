/** How many things the cards ask of you: the number of the Board tile, read the same way. */
import { useMemo } from 'react';
import { useBoardWorkCounts } from '../components/Layout/BoardTabCounts';
import { useBoardTasks } from '../lib/boardTasksStore';
import { useAttentionRows } from './attention';
import { boardAttention } from './attentionRollups';

export function useCardsWaiting(): number {
  const rows = useAttentionRows();
  const tasks = useBoardTasks();
  const lit = useMemo(() => boardAttention(rows, tasks, null).count, [rows, tasks]);
  return useBoardWorkCounts(undefined, lit).find((count) => count.kind === 'needsYou')?.n ?? 0;
}
