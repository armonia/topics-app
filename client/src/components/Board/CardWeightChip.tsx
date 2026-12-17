import { useGlobalDispatchCap } from '../../state/globalDispatchCap';
import { useT } from '../../hooks/useT';
import type { WithCardWeights } from '../../../../shared/card-live-weight';
import { cardWeightLabel } from './cardWeightLabel';

/** Live memory of the card's processes (its worktree and its checks), from the capacity reading: measured, not priced. */
export function CardWeightChip({ taskId }: { taskId: string }) {
  const tr = useT();
  const { capacity } = useGlobalDispatchCap();
  const reading = capacity as WithCardWeights | null;
  const label = cardWeightLabel(reading?.cardWeights, taskId, reading?.cardResources?.cards);
  if (!label) return null;
  const title = tr('board.card.liveWeightTitle', { peak: label.peak })
    + (label.usage ? ` · ${tr('board.card.liveUsageTitle', label.usage)}` : '');
  return (
    <span
      data-testid="card-live-weight"
      title={title}
      className="mt-1 inline-flex items-center rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 text-compact leading-4 md:text-mini text-app-text-heading"
    >{label.text}</span>
  );
}
