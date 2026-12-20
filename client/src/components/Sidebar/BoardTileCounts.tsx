import { useMemo } from 'react';
import { StatusIcon } from '../Board/atoms';
import { STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import { STATUS_LABEL, type BoardTask, type TaskStatus } from '../../lib/board';
import { boardRowCounts } from '../../lib/boardTabCounts';
import { useAttentionRows } from '../../state/attention';
import { boardAttention } from '../../state/attentionRollups';
import { useT } from '../../hooks/useT';
import { useBoardAttention, useBoardTabCounts } from '../Layout/BoardTabCounts';
import type { StatusCount } from '../../lib/boardTabCounts';

/**
 * The Board tile's counts, beside its glyph: the lit cards first (ATTN-16,
 * "awaiting you", the same rows the inbox counts), then the cards in progress.
 * Two at most: the tile is a third of the column. The per-project chips the old
 * Board row drew are gone (LAYOUT-43): each project's own Board sub-tab says
 * whose tasks they are.
 */
export function BoardTileCounts({ byStatus }: { byStatus: Record<TaskStatus, BoardTask[]> | undefined }) {
  const rows = useAttentionRows();
  const lit = useMemo(() => boardAttention(rows, null, null).count, [rows]);
  const counts = useMemo(() => boardRowCounts(byStatus, lit).slice(0, 2), [byStatus, lit]);
  return <StatusCountChips counts={counts} />;
}

/**
 * The same counts for ONE project's Board sub-tab: the lit cards (review) and
 * the cards in progress of that board, read through the hooks the project's
 * board tab uses, so the sub-tab and the tab say the same numbers.
 */
export function ProjectBoardCounts({ projectPath }: { projectPath: string }) {
  const lit = useBoardAttention(projectPath).count;
  const counts = useBoardTabCounts(projectPath);
  const merged = useMemo<StatusCount[]>(() => {
    const inProgress = counts.find((c) => c.status === 'in_progress')?.n ?? 0;
    return [{ status: 'review' as TaskStatus, n: lit }, { status: 'in_progress' as TaskStatus, n: inProgress }].filter((c) => c.n > 0);
  }, [lit, counts]);
  return <StatusCountChips counts={merged} />;
}

function StatusCountChips({ counts }: { counts: StatusCount[] }) {
  const tr = useT();
  if (counts.length === 0) return null;
  return (
    <span className="flex items-center gap-1" data-testid="board-status-counts">
      {counts.map(({ status, n }) => (
        <span
          key={status}
          data-testid={`board-count-${status}`}
          title={status === 'review' ? tr('attention.board.waiting', { n }) : `${STATUS_LABEL[status]}: ${n}`}
          className="flex items-center gap-0.5 tabular-nums text-mini text-app-text-secondary"
        >
          {status === 'review'
            ? <STATUS_ICON.wait className={`h-3 w-3 shrink-0 ${STATUS_INK.wait}`} aria-hidden />
            : <StatusIcon status={status} />}
          {n}
        </span>
      ))}
    </span>
  );
}
