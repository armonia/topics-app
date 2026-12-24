import { useLayoutEffect, useRef, useState, type MouseEvent, type SyntheticEvent } from 'react';
import { flushSync } from 'react-dom';
import { Kanban } from 'lucide-react';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import type { WorkCount } from '../../lib/boardTabCounts';
import { ROW_CARD, ROW_ACTIONS } from '../../lib/selectionStyles';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { Menu } from '../Shared/Menu';
import { MenuRowButton } from '../Shared/MenuRowButton';
import { WorkCountChips, WorkCountGlyph } from './BoardTileCounts';
import { RowChip } from './RowCountChip';
import { workCountText } from './workCountText';

/* The chip is 24 wide at least, and under a finger it answers on 44 without
 * taking them in the flow: the name keeps its width. */
const CHIP_CLASS = 'flex-shrink-0 min-w-6 coarse:after:left-1/2 coarse:after:right-auto coarse:after:w-full coarse:after:min-w-11 coarse:after:-translate-x-1/2';
/* Air between the chip and the row's hover commands. */
const RAIL_GAP = 4;
/* The narrowest column (248) less the window margin on both sides. Hung from the
 * chip's right edge at this width, the dropdown never leaves the column: a long
 * line wraps. */
const MENU_MAX_W = 232;

interface Fit { full: boolean; minWidth: number }
/** What the chip last looked like, per project: a chip drawn again starts from there. */
const lastFit = new Map<string, Fit>();

/** The moves of a fold opening or closing around this row; a spinner's endless ones are not. */
const foldMoves = (row: HTMLElement): Animation[] =>
  (row.closest('[data-project-shell]')?.getAnimations({ subtree: true }) ?? [])
    .filter((a) => !(a instanceof CSSAnimation) && !(a instanceof CSSTransition) && (a.playState === 'running' || a.playState === 'paused'));

/** The chip's box with nothing alive in it: measured, never seen. */
function ChipGhost({ counts }: { counts: WorkCount[] }) {
  return (
    <span className="inline-flex w-max min-w-6 items-center justify-center gap-1 px-1.5 text-mini leading-none tabular-nums">
      <Kanban size={11} className="flex-shrink-0" />
      {counts.map(({ kind, n }) => (
        <span key={kind} className="flex items-center gap-0.5"><span className="w-3" />{n}</span>
      ))}
    </span>
  );
}

const keepInChip = (e: SyntheticEvent) => e.stopPropagation();

/**
 * The project's board, as a chip on the project's row, beside the name, open or
 * folded: the board glyph and the numbers per state of work, read through the
 * hooks the project's board tab uses (LAYOUT-43).
 *
 * THE NAME COMES FIRST. The chip takes what the name leaves: all the numbers
 * when they fit, otherwise the most urgent one (`boardWorkCounts` is ordered:
 * needs you, working, pending) and a dropdown that says them all and opens the
 * board. A number is never clipped. The row's hover commands float over its
 * right end, so the chip counts on the room up to them, not up to the edge.
 *
 * ONE SHAPE, OPEN AND FOLDED. Open, the row has one command more (the «+») and
 * folded it may show a loader and its time: the chip fits the tighter of the
 * two, so it does not change while the project opens or closes.
 */
export function ProjectBoardChip({ projectPath, name, expanded, onOpen, onPressRow, onFill }: {
  projectPath: string;
  name: string;
  expanded: boolean;
  onOpen: () => void;
  /** A press on the empty stretch after the chip, which answers like the name. */
  onPressRow: (e: MouseEvent<HTMLElement>) => void;
  onFill: boolean;
}) {
  const tr = useT();
  const { isMobile } = useMobile();
  const counts = useBoardWorkCounts(projectPath, useBoardAttention(projectPath).count);
  const label = [tr('sidebar.projectBoard', { name }), ...counts.map((c) => workCountText(tr, c))].join(' · ');

  const slotRef = useRef<HTMLSpanElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const fullRef = useRef<HTMLSpanElement>(null);
  const compactRef = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState<Fit>(() => lastFit.get(projectPath) ?? { full: false, minWidth: 0 });
  const [menuOpen, setMenuOpen] = useState(false);

  // The room the row leaves in each state, for the row's width it was measured at.
  const roomRef = useRef<{ row: number; open?: number; folded?: number }>({ row: 0 });
  const numbers = counts.map((c) => `${c.kind}${c.n}`).join();

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const full = fullRef.current;
    const compact = compactRef.current;
    const row = slot?.closest<HTMLElement>(`.${ROW_CARD}`);
    if (!slot || !full || !compact || !row) return;
    const rail = row.querySelector<HTMLElement>(`:scope > .${ROW_ACTIONS}`);
    let gone = false;
    let measured = false;
    let waiting = false;
    const measure = (): Fit | null => {
      // The hub's share appears on hover and narrows the slot: the chip must
      // not change under the pointer that is about to press it.
      if (measured && row.matches(':hover') && row.querySelector(':scope > .project-hub-hint')) return null;
      const box = slot.getBoundingClientRect();
      if (box.width === 0 && compact.offsetWidth === 0) return null;
      measured = true;
      let covered = 0;
      const railStyle = rail && getComputedStyle(rail);
      // Without a hovering pointer the rail is in the flow and covers nothing.
      if (rail && railStyle?.position === 'absolute') {
        const add = expanded ? 0 : parseFloat(railStyle.getPropertyValue('--row-action-box')) || 0;
        covered = Math.max(0, box.right - rail.getBoundingClientRect().left + add + RAIL_GAP);
      }
      if (roomRef.current.row !== row.clientWidth) roomRef.current = { row: row.clientWidth };
      const rooms = roomRef.current;
      rooms[expanded ? 'open' : 'folded'] = box.width - covered;
      const room = Math.min(rooms.open ?? Infinity, rooms.folded ?? Infinity);
      row.style.setProperty('--board-chip', `${compact.offsetWidth + 8}px`);
      return { full: room >= full.offsetWidth - 0.5, minWidth: Math.ceil(compact.offsetWidth + covered) };
    };
    const apply = () => {
      const moves = foldMoves(row);
      if (moves.length > 0) {
        if (waiting) return;
        waiting = true;
        void Promise.allSettled(moves.map((a) => a.finished)).then(() => {
          waiting = false;
          if (!gone) flushSync(apply);
        });
        return;
      }
      const next = measure();
      if (!next) return;
      lastFit.set(projectPath, next);
      setFit((prev) => (prev.full === next.full && prev.minWidth === next.minWidth ? prev : next));
    };
    // Before the paint, now and at every change of size: a chip measured after
    // it showed all its numbers for a frame, then dropped them.
    apply();
    const observer = new ResizeObserver(() => flushSync(apply));
    for (const el of [slot, full, compact, rail]) if (el) observer.observe(el);
    return () => {
      gone = true;
      observer.disconnect();
      row.style.removeProperty('--board-chip');
    };
  }, [numbers, expanded, projectPath]);

  const shown = fit.full ? counts : counts.slice(0, 1);
  const hidesSome = shown.length < counts.length;

  return (
    // With a mouse the arrow's box trails 6px into the gap: the slot starts after it.
    <span ref={slotRef} className="flex flex-1 basis-0 min-w-0 self-stretch items-center pointer-fine:ml-1.5" style={{ minWidth: fit.minWidth }}>
      <span ref={anchorRef} className="inline-flex flex-shrink-0">
        <RowChip
          label={label}
          onPress={hidesSome ? () => setMenuOpen((open) => !open) : onOpen}
          expanded={hidesSome ? menuOpen : undefined}
          onFill={onFill}
          testId={`project-board-${name}`}
          className={CHIP_CLASS}
        >
          <Kanban size={11} aria-hidden="true" className="flex-shrink-0" />
          <span aria-hidden="true" className="contents"><WorkCountChips counts={shown} onFill={onFill} /></span>
        </RowChip>
      </span>
      <span aria-hidden="true" className="absolute invisible h-0 w-0 overflow-hidden">
        <span ref={fullRef} className="inline-block"><ChipGhost counts={counts} /></span>
        <span ref={compactRef} className="inline-block"><ChipGhost counts={counts.slice(0, 1)} /></span>
      </span>
      <span aria-hidden="true" className="flex-1 self-stretch min-w-0" onClick={onPressRow} />
      {/* The panel is portalled, but its events still climb the React tree:
          they stop here, or a press in it would also press the project's row. */}
      <span className="contents" onClick={keepInChip} onDoubleClick={keepInChip} onContextMenu={keepInChip} onTouchStart={keepInChip} onPointerDown={keepInChip}>
        <Menu open={menuOpen && hidesSome} anchorRef={anchorRef} onClose={() => setMenuOpen(false)} ariaLabel={tr('sidebar.projectBoard', { name })} testId="project-board-menu" align="right" minWidth={180} maxWidth={MENU_MAX_W}>
          {counts.map((c) => (
            <div key={c.kind} data-testid={`project-board-menu-${c.kind}`} className="flex items-center gap-2 px-3 py-1 text-mini tabular-nums text-app-text-secondary">
              <WorkCountGlyph kind={c.kind} />
              {workCountText(tr, c)}
            </div>
          ))}
          <MenuRowButton isMobile={isMobile} testId="project-board-menu-open" onClick={() => { setMenuOpen(false); onOpen(); }}>
            <Kanban size={14} aria-hidden="true" className="flex-shrink-0" />
            {tr('sidebar.openBoard')}
          </MenuRowButton>
        </Menu>
      </span>
    </span>
  );
}
