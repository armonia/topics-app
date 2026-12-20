import { useMemo } from 'react';
import { STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import type { WorkCount, WorkCountKind } from '../../lib/boardTabCounts';
import { useAttentionRows } from '../../state/attention';
import { boardAttention } from '../../state/attentionRollups';
import { useT } from '../../hooks/useT';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { useDispatchBrakes } from '../../state/dispatchBrakes';
import { holdingBrakes } from '../Board/brakeText';
import { BoardBrakeTag } from './BoardBrakeTag';

/** The tile's three numbers (`boardWorkCounts`), the lit cards (ATTN-16) on the needs-you one. */
function useTileCounts() {
  const rows = useAttentionRows();
  const lit = useMemo(() => boardAttention(rows, null, null).count, [rows]);
  return useBoardWorkCounts(undefined, lit);
}

/**
 * The Board tile's badge: what needs you (ATTN-16, the lit cards the inbox
 * counts), in the amber of a wait, hung on the glyph's corner the way
 * Automazioni hangs its own (card 76c69af7: badges small, attached to the
 * glyph, never over it). The caller places it (`NAV_TILE_BADGE`).
 */
export function BoardTileBadge({ className }: { className: string }) {
  const tr = useT();
  const needs = useTileCounts().find((c) => c.kind === 'needsYou');
  if (!needs) return null;
  const label = tr('attention.board.waiting', { n: needs.n });
  return <NotificationBadge count={needs.n} variant="needsYou" title={label} ariaLabel={label} className={className} testId="board-count-review" />;
}

/**
 * The tile's status line under its name, there only when it has something to
 * say (an empty line took a row's height): what works and what waits, then
 * the brake tag. The per-project chips the old Board row drew are gone
 * (LAYOUT-43): each project's own Board sub-tab says whose tasks they are.
 */
export function BoardTileDetail({ className }: { className: string }) {
  const counts = useTileCounts().filter((c) => c.kind !== 'needsYou');
  const holding = holdingBrakes(useDispatchBrakes());
  if (counts.length === 0 && holding.length === 0) return null;
  return (
    <span data-testid="sidebar-board-tail" className={className}>
      <span className="inline-flex max-w-full items-center gap-1">
        <WorkCountChips counts={counts} testIdPrefix="board" />
        <BoardBrakeTag />
      </span>
    </span>
  );
}

/**
 * The same three numbers for ONE project's Board sub-tab, read through the
 * hooks the project's board tab uses, so the sub-tab and the tab say the same.
 */
export function ProjectBoardCounts({ projectPath }: { projectPath: string }) {
  const lit = useBoardAttention(projectPath).count;
  return <WorkCountChips counts={useBoardWorkCounts(projectPath, lit)} />;
}

/** The test id of each number: `review` and `in_progress` are the ids the first two always had. */
const TEST_ID: Record<WorkCountKind, string> = {
  needsYou: 'count-review',
  working: 'count-in_progress',
  pending: 'count-pending',
};

/**
 * One glyph and a number per state of work, the glyphs of `loaderState.ts`:
 * needs you is the still amber "your turn" mark, working the working loader,
 * pending the slow indigo orbit. The tab Board draws the same chips.
 */
export function WorkCountChips({ counts, size = 12, testIdPrefix = 'board' }: {
  counts: WorkCount[];
  size?: number;
  /** `board` in the sidebar (`board-count-review`), `tab-board` on the tab. */
  testIdPrefix?: string;
}) {
  const tr = useT();
  if (counts.length === 0) return null;
  return (
    <span className="flex items-center gap-1" data-testid={`${testIdPrefix}-status-counts`}>
      {counts.map(({ kind, n }) => (
        <span
          key={kind}
          data-testid={`${testIdPrefix}-${TEST_ID[kind]}`}
          data-loader-state={kind === 'needsYou' ? 'waiting' : kind}
          data-count={n}
          data-notification-count={kind === 'needsYou' ? n : undefined}
          title={kind === 'needsYou' ? tr('attention.board.waiting', { n }) : tr(kind === 'working' ? 'board.counts.working' : 'board.counts.pending', { n })}
          className="flex items-center gap-0.5 tabular-nums text-mini text-app-text-secondary"
        >
          {kind === 'needsYou'
            ? <STATUS_ICON.wait className={`h-3 w-3 shrink-0 ${STATUS_INK.wait}`} aria-hidden />
            : <SparkLoader size={size} state={kind} className="shrink-0" />}
          {n}
        </span>
      ))}
    </span>
  );
}
