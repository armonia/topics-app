import { useMemo } from 'react';
import { StatusIcon } from '../Board/atoms';
import { STATUS_LABEL, type BoardTask, type TaskStatus } from '../../lib/board';
import { boardRowCounts } from '../../lib/boardTabCounts';
import { useAttentionRows } from '../../state/attention';
import { boardAttention } from '../../state/attentionRollups';
import { useT } from '../../hooks/useT';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { useDispatchBrakes } from '../../state/dispatchBrakes';
import { holdingBrakes } from '../Board/brakeText';
import { BoardBrakeTag } from './BoardBrakeTag';

/** The tile's open-work counts, the lit cards (ATTN-16) on the review slot. */
function useTileCounts(byStatus: Record<TaskStatus, BoardTask[]> | undefined) {
  const rows = useAttentionRows();
  const lit = useMemo(() => boardAttention(rows, null, null).count, [rows]);
  return useMemo(() => boardRowCounts(byStatus, lit).slice(0, 2), [byStatus, lit]);
}

/**
 * The Board tile's badge: the lit cards (ATTN-16, "awaiting you", the same rows
 * the inbox counts), in the amber of a wait, hung on the glyph's corner the
 * way Automazioni hangs its own (card 76c69af7, 18/12: «badges small, attached
 * to the glyph, never over it»). The caller places it (`NAV_TILE_BADGE`).
 */
export function BoardTileBadge({ byStatus, className }: { byStatus: Record<TaskStatus, BoardTask[]> | undefined; className: string }) {
  const tr = useT();
  const review = useTileCounts(byStatus).find((c) => c.status === 'review');
  if (!review) return null;
  const label = tr('attention.board.waiting', { n: review.n });
  return <NotificationBadge count={review.n} variant="needsYou" title={label} ariaLabel={label} className={className} testId="board-count-review" />;
}

/**
 * The Board tile's status line, under its name like the Agents tile's: the
 * cards in progress, icon and number. The lit ones are the badge on the glyph
 * (`BoardTileBadge`). The per-project chips the old Board row drew are gone
 * (LAYOUT-43): each project's own Board sub-tab says whose tasks they are.
 */
export function BoardTileCounts({ byStatus }: { byStatus: Record<TaskStatus, BoardTask[]> | undefined }) {
  const counts = useTileCounts(byStatus).filter((c) => c.status !== 'review');
  if (counts.length === 0) return null;
  return (
    <span className="flex items-center gap-1" data-testid="board-status-counts">
      {counts.map(({ status, n }) => (
        <span
          key={status}
          data-testid={`board-count-${status}`}
          title={`${STATUS_LABEL[status]}: ${n}`}
          className="flex items-center gap-0.5 tabular-nums text-mini text-app-text-secondary"
        >
          <StatusIcon status={status} />
          {n}
        </span>
      ))}
    </span>
  );
}

/**
 * The tile's status line, there only when it has something to say (card
 * 76c69af7): an empty line still took a row's height and pushed the tile from
 * 44 to 55 high with nothing in it.
 */
export function BoardTileDetail({ byStatus, className }: { byStatus: Record<TaskStatus, BoardTask[]> | undefined; className: string }) {
  const counts = useTileCounts(byStatus).filter((c) => c.status !== 'review');
  const holding = holdingBrakes(useDispatchBrakes());
  if (counts.length === 0 && holding.length === 0) return null;
  return (
    <span data-testid="sidebar-board-tail" className={className}>
      <span className="inline-flex max-w-full items-center gap-1">
        <BoardTileCounts byStatus={byStatus} />
        <BoardBrakeTag />
      </span>
    </span>
  );
}
