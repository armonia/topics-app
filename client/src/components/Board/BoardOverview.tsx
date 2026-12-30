/**
 * THE BOARD AT A GLANCE: a tile per project, a square per card. «Projects» draws
 * the cards of each project in one field, as large as the page lets them all be
 * in view; «Versions» splits them by the version that holds them. A tile opens
 * IN PLACE: it takes the whole row and shows the project's real lane (columns,
 * cards, dragging), with the others around it.
 *
 * What it draws is what the columns would: the same tasks, already filtered.
 */
import '../../lib/i18n-board-words';
import '../../lib/i18n-card-words';
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppWindow, Maximize2, Minimize2 } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { useObjectMenu } from '../Shared/ObjectMenu';
import { scrollParentOf } from '../../lib/boardVirtualViewport';
import { STATUS_CHIP } from '../../lib/statusVisual';
import { RowButton } from '../../ui/primitives/Button';
import type { GroupNode } from './boardGrouping';
import { NO_VALUE } from './boardGrouping';
import {
  countTones, openedOrder, packColumns, projectColumns, splitByVersion, tileSpan, versionColumns, versionsTileHeight,
  type CardTone, type VersionGroup,
} from './overviewModel';
import { TILE_GAP } from './boardGeometry';
import type { BoardOverviewLevel, ZoomState } from './boardZoom';
import { goalCounts, goalState, type Goal, type GoalForecast } from './goals';
import { GoalDateLine, GoalTargetLine } from './goalBits';
import { ProjectGroupHeader } from './ProjectGroupHeader';
import { CardSquares } from './CardSquares';
import type { OpenTask } from './constants';
import { ToneSquare } from './ToneSquare';

/** The squares grow from the smallest to the largest side that keeps the whole board in one page. */
const SQUARE_MIN = 10;
const SQUARE_MAX = 36;

export interface BoardOverviewProps {
  level: BoardOverviewLevel;
  /** One group per project, in the board's order; a single one with no head on a project's own board. */
  groups: readonly GroupNode[];
  /** The board of one project: no tile to open, its versions are the page. */
  oneProject: boolean;
  open: string | null;
  openLevel: ZoomState['openLevel'] | null;
  onOpen: (projectId: string) => void;
  onClose: () => void;
  goals: readonly Goal[];
  forecasts: ReadonlyMap<string, GoalForecast | null>;
  /** The version whose panel is open. */
  openGoal: string | null;
  onOpenGoal: (key: string) => void;
  onOpenCard: OpenTask;
  /** A version with no card in view shows too (no filter is hiding its cards). */
  keepEmpty: (goal: Goal) => boolean;
  parentOf: ReadonlyMap<string, string>;
  nameById: ReadonlyMap<string, string>;
  pathById: ReadonlyMap<string, string>;
  /** The project of the card being written, drawn as a dashed square. */
  draftProject: string | null;
  /** Said above the tiles (the versions could not be read). */
  notice?: ReactNode;
  /** The project's own columns. */
  renderLane: (node: GroupNode) => ReactNode;
}

export function BoardOverview(props: BoardOverviewProps) {
  const { level, groups, oneProject, open, openLevel, onOpen, onClose, goals, parentOf, keepEmpty } = props;
  const tr = useT();
  const root = useRef<HTMLDivElement>(null);
  const width = useWidth(root);
  useTopEdge(root);
  const openNode = open === null ? undefined : groups.find((g) => g.key === open);
  // An opened project whose last card left (a filter, a card archived) has nothing to show: back to the whole board.
  useLayoutEffect(() => { if (open !== null && !openNode) onClose(); }, [open, openNode, onClose]);
  const versionsOf = useMemo(() => new Map((level === 'versions' || openLevel === 'versions' ? groups : []).map((g) => [g.key, splitByVersion(g.tasks, g.key, goals, { parentOf, keepEmpty })])),
    [level, openLevel, groups, goals, parentOf, keepEmpty]);

  const columns = projectColumns(width);
  const spans = useMemo(() => groups.map((g) => tileSpan(g.count, columns)), [groups, columns]);
  useSquareSide(root, level === 'projects' && !openNode, `${width}:${groups.map((g) => g.count).join()}`);

  if (groups.length === 0) return <p ref={root} data-testid="board-overview-empty" className="py-10 text-center text-body-lg text-app-text-secondary">{tr('board.overview.empty')}</p>;

  const versions = (node: GroupNode, wide: boolean) => <Versions {...props} node={node} split={versionsOf.get(node.key)!} wide={wide} />;
  const tile = (node: GroupNode, body: ReactNode, span = 1) => (
    <Tile key={node.key} {...props} node={node} opened={false} span={span} onToggle={() => onOpen(node.key)}>{body}</Tile>
  );

  let body: ReactNode;
  if (oneProject) {
    body = groups.map((g) => <Fragment key={g.key}>{versions(g, true)}</Fragment>);
  } else if (openNode || level === 'projects') {
    const byId = new Map(groups.map((g, i) => [g.key, { node: g, span: spans[i]! }]));
    const order = openNode ? openedOrder(groups.map((g) => g.key), openNode.key, spans, columns) : groups.map((g) => g.key);
    body = (
      <div className="grid grid-flow-row-dense gap-2" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {order.map((id) => {
          const { node, span } = byId.get(id)!;
          if (node !== openNode) return tile(node, <ProjectField node={node} draft={props.draftProject === id} />, span);
          return (
            <Tile key={id} {...props} node={node} opened span={0} onToggle={onClose}>
              {/* The columns share the TILE's width, not the board's: their widths are written against the nearest `board` container. */}
              <div className="@container/board min-w-0">{openLevel === 'versions' ? versions(node, true) : props.renderLane(node)}</div>
            </Tile>
          );
        })}
      </div>
    );
  } else {
    const cols = versionColumns(width);
    const inner = (width - TILE_GAP * (cols - 1)) / cols;
    const packed = packColumns(groups.map((g) => {
      const { versions: list, loose } = versionsOf.get(g.key)!;
      return versionsTileHeight(list.map((v) => v.tasks.length), loose.length, inner);
    }), cols);
    body = (
      <div className="flex items-start gap-2">
        {packed.map((column, i) => (
          <div key={i} className="flex min-w-0 flex-1 flex-col gap-2">{column.map((at) => tile(groups[at]!, versions(groups[at]!, false)))}</div>
        ))}
      </div>
    );
  }
  return (
    <div ref={root} data-testid="board-overview" data-level={level} className="flex shrink-0 flex-col gap-2">
      <Legend groups={groups} />
      {props.notice}
      {body}
    </div>
  );
}

/** What the colours mean, with how many of each: the one line that makes the squares readable. */
function Legend({ groups }: { groups: readonly GroupNode[] }) {
  const tr = useT();
  const counts = useMemo(() => countTones(groups.flatMap((g) => g.tasks)), [groups]);
  const said: [CardTone, string][] = [
    ['wait', tr(counts.wait === 1 ? 'board.goal.waitingOne' : 'board.goal.waitingMany', { count: counts.wait })],
    ['working', tr('board.overview.working', { count: counts.working })],
    ['idle', tr(counts.idle === 1 ? 'board.overview.idleOne' : 'board.overview.idleMany', { count: counts.idle })],
    ['done', tr(counts.done === 1 ? 'board.overview.closedOne' : 'board.overview.closedMany', { count: counts.done })],
  ];
  return (
    <div data-testid="board-overview-legend" className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-compact leading-4 tabular-nums text-app-text-secondary">
      {said.filter(([tone]) => tone !== 'done' || counts.done > 0).map(([tone, words]) => (
        <span key={tone} className="flex items-center gap-1.5"><ToneSquare tone={tone} className="h-2.5 w-2.5" />{words}</span>
      ))}
    </div>
  );
}

function Tile({ node, nameById, pathById, opened, span, onToggle, children }: BoardOverviewProps & {
  node: GroupNode; opened: boolean; span: number; onToggle: () => void; children: ReactNode;
}) {
  const tr = useT();
  const counts = useMemo(() => countTones(node.tasks), [node.tasks]);
  const name = node.key === NO_VALUE ? tr('board.filter.noProject') : nameById.get(node.key) ?? node.key;
  const waiting = tr(counts.wait === 1 ? 'board.goal.waitingOne' : 'board.goal.waitingMany', { count: counts.wait });
  const path = pathById.get(node.key);
  const tileMenu = useObjectMenu({
    label: name, testId: 'board-tile-menu',
    items: [
      { id: 'toggle', label: tr(opened ? 'board.group.collapse' : 'board.group.expand', { name }), icon: opened ? Minimize2 : Maximize2, run: onToggle },
      !!path && { id: 'window', label: tr('board.task.openProjectWindow', { name }), icon: AppWindow, run: () => { window.dispatchEvent(new CustomEvent('topics:open-project', { detail: { projectPath: path } })); } },
    ],
  });
  return (
    // The whole tile is the target; its head is the button the keyboard and a screen reader find.
    <section
      data-testid="board-project-tile" data-zoom-group={node.key} data-open={opened || undefined} {...tileMenu.target}
      onClick={opened ? undefined : (e) => { if (!(e.target as Element).closest('button')) onToggle(); }}
      style={{ gridColumn: opened ? '1 / -1' : span > 1 ? `span ${span}` : undefined }}
      className={`group/tile relative isolate flex min-w-0 flex-col ${opened ? 'gap-2 p-2 sm:px-3 sm:pb-3' : 'cursor-pointer gap-1.5 p-2 sm:px-2.5'}`}
    >
      <span data-zoom-frame="" aria-hidden="true" className={`absolute inset-0 -z-10 rounded border bg-surface ${opened ? 'border-app-border-light' : 'border-app-border group-hover/tile:border-app-border-light group-hover/tile:bg-app-hover'}`} />
      <ProjectGroupHeader
        projectId={node.key} name={name} path={path} zoomKey={node.key}
        collapsed={!opened} onToggle={onToggle} testId="board-project-tile-head"
      >
        {counts.wait > 0 && (
          <span data-testid="board-tile-waiting" data-zoom-part={opened ? undefined : `${node.key}:waiting`} title={waiting} className={`shrink-0 rounded-xs px-1.5 text-compact font-semibold leading-5 tabular-nums ${STATUS_CHIP.wait}`}>
            {opened ? waiting : counts.wait}
          </span>
        )}
      </ProjectGroupHeader>
      {children}
      {tileMenu.menu}
    </section>
  );
}

/** Every card of the project, one square each, and how many are open. */
function ProjectField({ node, draft }: { node: GroupNode; draft: boolean }) {
  const tr = useT();
  const counts = useMemo(() => countTones(node.tasks), [node.tasks]);
  const open = node.count - counts.done;
  // The squares' name: the same counts the line under them shows, with who waits for you.
  const said = [tr(open === 1 ? 'board.overview.openOne' : 'board.overview.openMany', { count: open }),
    ...(counts.wait > 0 ? [tr(counts.wait === 1 ? 'board.goal.waitingOne' : 'board.goal.waitingMany', { count: counts.wait })] : []),
    ...(counts.working > 0 ? [tr('board.overview.working', { count: counts.working })] : [])];
  return <>
    <CardSquares tasks={node.tasks} fluid label={said.join(', ')} className="px-1">
      {draft && <span data-testid="board-tile-draft" className="block size-[var(--sq,10px)] rounded-[min(var(--radius-xs),25%)] border border-dashed border-primary" />}
    </CardSquares>
    <span aria-hidden="true" data-zoom-part={`${node.key}:counts`} className="mt-auto flex min-w-0 flex-wrap gap-x-3 px-1 text-compact leading-4 tabular-nums text-app-text-muted">
      <span>{said[0]}</span>
      {counts.working > 0 && <span className="text-app-text-secondary">{tr('board.overview.working', { count: counts.working })}</span>}
      {counts.done > 0 && <span>{tr(counts.done === 1 ? 'board.overview.closedOne' : 'board.overview.closedMany', { count: counts.done })}</span>}
    </span>
  </>;
}

function Versions({ node, split, wide, ...props }: BoardOverviewProps & { node: GroupNode; split: { versions: VersionGroup<BoardTask>[]; loose: BoardTask[] }; wide: boolean }) {
  const tr = useT();
  return (
    <div className={wide ? 'grid grid-cols-1 items-start gap-2 sm:grid-cols-[repeat(auto-fill,minmax(18rem,1fr))]' : 'flex flex-col gap-1'} data-testid="board-versions" data-project-id={node.key}>
      {split.versions.map((v) => <VersionRow key={v.goal.key} group={v} forecast={props.forecasts.get(v.goal.key)} open={props.openGoal === v.goal.key} onOpen={props.onOpenGoal} onOpenCard={props.onOpenCard} boxed={wide} />)}
      {split.loose.length > 0 && (
        <div data-testid="board-no-version" className={wide && split.versions.length > 0 ? 'flex flex-col gap-2 rounded border border-app-border p-2' : 'flex flex-col gap-2'}>
          {split.versions.length > 0 && <span className={`px-1 text-compact leading-4 text-app-text-muted ${wide ? '' : 'mt-1'}`}>{tr('board.overview.noVersion')}</span>}
          <CardSquares tasks={split.loose} label={tr('board.overview.noVersion')} onOpen={props.onOpenCard} className="px-1" />
        </div>
      )}
    </div>
  );
}

function VersionRow({ group: { goal, tasks }, forecast, open, onOpen, onOpenCard, boxed }: {
  group: VersionGroup<BoardTask>; forecast: GoalForecast | null | undefined; open: boolean; onOpen: (key: string) => void; onOpenCard: OpenTask; boxed: boolean;
}) {
  const tr = useT();
  const locale = useLocale();
  const counts = goalCounts(forecast);
  const state = goalState(goal, forecast);
  // A version with no date to give says nothing about it here: thirty lines of «no date» would hide the ones that have it.
  const dated = state.kind !== 'no_pace' && state.kind !== 'unavailable';
  const waiting = countTones(tasks).wait;
  const said = tr(waiting === 1 ? 'board.goal.waitingOne' : 'board.goal.waitingMany', { count: waiting });
  return (
    <div data-zoom-box={goal.key} className={`flex min-w-0 flex-col rounded ${boxed ? 'border border-app-border' : ''} ${open ? 'bg-app-inset' : ''}`}>
    <RowButton
      data-testid="board-version" data-goal-key={goal.key} aria-expanded={open} onClick={() => onOpen(goal.key)}
      className={`flex w-full min-w-0 flex-col gap-1.5 rounded ${boxed ? 'p-2' : 'py-1.5'}`}
    >
      <span className="flex min-w-0 items-start gap-2 px-1">
        <span className="min-w-0 flex-1 break-words text-compact font-medium leading-5 text-app-text">{goal.title}</span>
        {waiting > 0 && <span title={said} className={`shrink-0 rounded-xs px-1.5 text-compact font-semibold leading-5 tabular-nums ${STATUS_CHIP.wait}`}>{waiting}</span>}
      </span>
      <span className="flex min-w-0 items-baseline gap-3 px-1 text-mini leading-4">
        {counts && <span className="shrink-0 tabular-nums text-app-text-secondary">{tr('board.goal.doneOf', { done: counts.done, total: counts.total })}</span>}
        {(dated || goal.targetDate) && <span className="ml-auto min-w-0 text-right">{dated ? <GoalDateLine state={state} locale={locale} calm /> : <GoalTargetLine date={goal.targetDate!} locale={locale} />}</span>}
      </span>
      {counts && (
        <span aria-hidden="true" className="mx-1 h-1 overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
          <span className="block h-full rounded-full bg-emerald-500" style={{ width: `${Math.round((counts.done / counts.total) * 100)}%` }} />
        </span>
      )}
    </RowButton>
    {tasks.length > 0 && <CardSquares tasks={tasks} label={goal.title} onOpen={onOpenCard} className={boxed ? 'px-3 pb-2' : 'px-1 pb-1.5'} />}
    </div>
  );
}

/** On a phone the page fades into its top edge (`scroll-under-chrome`): at rest there is nothing above, so no fade over the legend. */
function useTopEdge(ref: React.RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const scroller = ref.current && scrollParentOf(ref.current);
    if (!scroller) return;
    const read = () => scroller.toggleAttribute('data-at-top', scroller.scrollTop < 2);
    read();
    scroller.addEventListener('scroll', read, { passive: true });
    return () => { scroller.removeEventListener('scroll', read); scroller.removeAttribute('data-at-top'); };
  }, [ref]);
}

/** The width the tiles share. The first read is before the first paint. */
function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(1024);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => { if (el.clientWidth > 0) setWidth(el.clientWidth); };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

/** The sides already found, by what is drawn and the room it had: coming back to «Projects» measures nothing. */
const FITTED = new Map<string, number>();

/** The height the page really has for the tiles: its paddings, without what `useZoomFlight` may have added to them inline. */
function pageRoom(scroller: HTMLElement): number {
  const { paddingTop, paddingBottom } = scroller.style;
  Object.assign(scroller.style, { paddingTop: '', paddingBottom: '' });
  const own = getComputedStyle(scroller);
  const room = scroller.clientHeight - parseFloat(own.paddingTop) - parseFloat(own.paddingBottom);
  Object.assign(scroller.style, { paddingTop, paddingBottom });
  return room;
}

/**
 * The largest square that keeps every tile in one page, found by trying: the
 * wrapping of the names and of the squares decides the height, not a formula.
 * While a project is open the side stays as it was, so the other tiles do not move.
 */
function useSquareSide(ref: React.RefObject<HTMLElement | null>, fit: boolean, content: string): void {
  const [page, setPage] = useState(0);
  useLayoutEffect(() => {
    const scroller = ref.current && scrollParentOf(ref.current);
    if (!scroller) return;
    const ro = new ResizeObserver(() => setPage(scroller.clientHeight));
    ro.observe(scroller);
    return () => ro.disconnect();
  }, [ref]);
  useLayoutEffect(() => {
    const el = ref.current, scroller = el && scrollParentOf(el);
    if (!fit || !el || !scroller) return;
    const room = pageRoom(scroller);
    const known = `${content}@${room}`;
    let best = FITTED.get(known) ?? 0;
    if (best === 0) {
      // Halving, not one size at a time: every try lays the whole page out again (12 of them were 370 ms).
      best = SQUARE_MIN;
      for (let above = SQUARE_MAX + 1; above - best > 1;) {
        const side: number = (best + above) >> 1;
        el.style.setProperty('--sq', `${side}px`);
        if (el.offsetHeight <= room) best = side; else above = side;
      }
      if (FITTED.size > 50) FITTED.clear();
      FITTED.set(known, best);
    }
    el.style.setProperty('--sq', `${best}px`);
  }, [ref, fit, content, page]);
}
