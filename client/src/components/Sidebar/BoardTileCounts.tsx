import { useMemo } from 'react';
import { STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import type { WorkCount, WorkCountKind } from '../../lib/boardTabCounts';
import { useAttentionRows } from '../../state/attention';
import { boardAttention } from '../../state/attentionRollups';
import { useT } from '../../hooks/useT';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { SparkLoader } from '../Layout/StreamingIndicator';

/**
 * The Board tile's counts, beside its glyph: the three numbers of every board
 * (`boardWorkCounts`): what needs you (ATTN-16, the lit cards the inbox
 * counts), what works, what waits on something that is not you. Zeros are
 * left out. The per-project chips the old Board row drew are gone
 * (LAYOUT-43): each project's own Board sub-tab says whose tasks they are.
 */
export function BoardTileCounts() {
  const rows = useAttentionRows();
  const lit = useMemo(() => boardAttention(rows, null, null).count, [rows]);
  return <WorkCountChips counts={useBoardWorkCounts(undefined, lit)} />;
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
