/**
 * A project board's open work by column, as bare numbers in the colours of the
 * global board's columns (LAYOUT-USAB-10): to do, in progress, review. Each
 * number names its column in its tooltip. Drawn by the project's board tab when
 * the bar has room and by its row in the sidebar; with no room the tab leaves
 * them to its slot's tooltip.
 */
import { STATUS_LABEL } from '../../lib/board';
import type { StatusCount } from '../../lib/boardTabCounts';
import { STATUS_ICON_COLOR } from './constants';

export function BoardStatusTrail({ counts, testId }: { counts: readonly StatusCount[]; testId: string }) {
  if (counts.length === 0) return null;
  return (
    <span data-testid={testId} className="flex shrink-0 items-center gap-1.5 text-mini font-semibold leading-none tabular-nums">
      {counts.map(({ status, n }) => (
        <span key={status} data-testid={`${testId}-${status}`} title={`${STATUS_LABEL[status]}: ${n}`} className={STATUS_ICON_COLOR[status]}>
          {n}
        </span>
      ))}
    </span>
  );
}
