import { useGlobalDispatchCap } from '../../state/globalDispatchCap';
import { useT } from '../../hooks/useT';
import type { WithCardWeights } from '../../../../shared/card-live-weight';
import { fmtMem } from './liveWeight';
import '../../lib/i18n-card-words';

/** Heavy checks waiting for a place, with the memory they would take; absent when nothing waits. */
export function CheckQueueChip() {
  const tr = useT();
  const { capacity } = useGlobalDispatchCap();
  const q = (capacity as WithCardWeights | null)?.checkQueue;
  if (!q || !(q.waiting > 0)) return null;
  const label = { waiting: q.waiting, running: q.running, mem: fmtMem(q.waitingMemMB) };
  return (
    <div className="px-3 pb-1">
    <span
      data-testid="check-queue-weight"
      title={tr('board.checkQueue.title', { running: label.running })}
      className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 text-compact leading-4 md:text-mini text-app-text-heading"
    >{tr('board.checkQueue.chip', { waiting: label.waiting, mem: label.mem })}</span>
    </div>
  );
}
