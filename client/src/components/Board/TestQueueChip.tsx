import { FlaskConical } from 'lucide-react';
import { useGlobalDispatchCap } from '../../state/globalDispatchCap';
import { useT } from '../../hooks/useT';
import type { WithCardWeights } from '../../../../shared/card-live-weight';
import { testQueueLabel } from './testQueueLabel';
import { TOOLBAR_CONTROL_H } from './constants';

/**
 * The weight of the test queue in the board's bar: the heavy checks running on
 * this machine with their measured trees, and those handed to CI. Absent while
 * no heavy check is queued.
 */
export function TestQueueChip() {
  const tr = useT();
  const { capacity } = useGlobalDispatchCap();
  const label = testQueueLabel((capacity as WithCardWeights | null)?.heavyCheckQueue);
  if (!label) return null;
  return (
    <span
      data-testid="board-test-queue"
      title={tr('board.testQueue.title', { local: label.local, offloaded: label.offloaded, mem: label.mem, max: label.max })}
      className={`inline-flex ${TOOLBAR_CONTROL_H} items-center gap-1 whitespace-nowrap rounded px-1.5 text-mini tabular-nums text-app-text-secondary`}
    >
      <FlaskConical className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {tr('board.testQueue.chip', { count: label.count, mem: label.mem })}
    </span>
  );
}
