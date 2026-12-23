import { MemoryStick } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useCardLiveWeight } from '../../state/cardLiveWeights';
import { STATUS_GLYPH_PX } from '../../lib/board';
import { fmtMem, fmtRate, liveWeightLabel, liveWeightMemMB } from './liveWeight';

/** What the card in progress weighs on this machine now, measured (MACHINE-44). Nothing while unread. */
export function CardLiveWeightChip({ taskId }: { taskId: string }) {
  const tr = useT();
  const w = useCardLiveWeight(taskId);
  if (!w) return null;
  const disk = fmtRate(w.diskBytesPerSec);
  const checks = w.checkMB ? tr('board.liveWeight.checks', { mem: fmtMem(w.checkMB), peak: fmtMem(w.checkPeakMB ?? w.checkMB) }) : '';
  const title = tr('board.liveWeight.title', {
    mem: fmtMem(liveWeightMemMB(w)),
    peak: fmtMem(w.peakMB + (w.checkPeakMB ?? 0)),
    cpu: w.cpuPct == null ? '-' : `${w.cpuPct.toFixed(1)}%`,
    disk: disk ?? '-',
  }) + checks;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 tabular-nums" data-testid="card-live-weight" title={title}>
      <MemoryStick size={STATUS_GLYPH_PX} className="shrink-0" aria-hidden />
      {liveWeightLabel(w)}
    </span>
  );
}
