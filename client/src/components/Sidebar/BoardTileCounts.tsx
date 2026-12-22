import { useMemo, type ComponentProps } from 'react';
import { STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import type { WorkCount, WorkCountKind } from '../../lib/boardTabCounts';
import { useAttentionRows } from '../../state/attention';
import { boardAttention } from '../../state/attentionRollups';
import { useT } from '../../hooks/useT';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { useDispatchBrakes } from '../../state/dispatchBrakes';
import { brakeHeldText, holdingBrakes } from '../Board/brakeText';
import { BoardBrakeTag } from './BoardBrakeTag';
import { DoorRow } from './DoorRow';
import { TileCount } from './TileCount';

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
 * What runs behind the Board, on the glyph's line (card 76c69af7): the brake while a provider's wall holds
 * cards, else the cards in work, else the ones waiting on their own work. The rest is in the tile's tooltip.
 */
export function BoardTileWork({ className }: { className: string }) {
  const tr = useT();
  const counts = useTileCounts();
  const state = useDispatchBrakes();
  const holding = holdingBrakes(state);
  if (holding.length > 0) return <BoardBrakeTag className={className} />;
  const work = counts.find((c) => c.kind === 'working') ?? counts.find((c) => c.kind === 'pending');
  if (!work) return null;
  const working = work.kind === 'working';
  return (
    <TileCount
      tone={working ? 'working' : 'pending'}
      state={working ? 'working' : 'pending'}
      testId={`board-${TEST_ID[work.kind]}`}
      title={tr(COUNT_TEXT[work.kind], { n: work.n })}
      className={className}
    >
      {work.n}
    </TileCount>
  );
}

/** The Board tile: its tooltip says every count in words, the one a narrow tile has no room for included. */
export function BoardDoorRow({ title, ...row }: ComponentProps<typeof DoorRow>) {
  const tr = useT();
  const counts = useTileCounts();
  const brake = brakeHeldText(useDispatchBrakes(), tr);
  const words = counts.map((c) => tr(COUNT_TEXT[c.kind], { n: c.n }));
  return <DoorRow {...row} title={[title, ...words, brake].filter(Boolean).join(' · ')} />;
}

/** Each number in words. */
const COUNT_TEXT: Record<WorkCountKind, string> = {
  needsYou: 'attention.board.waiting',
  working: 'board.counts.working',
  pending: 'board.counts.pending',
};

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
