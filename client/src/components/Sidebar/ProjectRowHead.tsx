import { lazy, memo, Suspense, type MouseEvent } from 'react';
import { Pin } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useProjectNames } from '../../lib/projectLabel';
import { sameJsonValue } from '../../lib/sameJsonValue';
import { startDragPreview } from '@/lib/dragPreview';
import { rememberDraggedPane } from '@/lib/dragPayload';
import { DND_TYPES } from '@/lib/dndTypes';
import type { PaneType } from '@/types';
import { ARCHIVED_ROW, ROW_CARD, ROW_CHEVRON_HIT, ROW_CHEVRON_SLOT, ROW_GAP, ROW_HEAD, ROW_LEAD_SLOT, ROW_PX, ROW_TRAIL, ROW_WIDTH_SCOPE, sidebarRowCard, TAB_LABEL } from '@/lib/selectionStyles';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { NewTabButton } from '../Shared/NewTabButton';
import { ElsewhereGlyph } from './ElsewhereGlyph';
import { LongPressRow } from './LongPressRow';
import { ProjectGlyphSlot } from './ProjectGlyphSlot';
import { ProjectPauseSign } from './ProjectPauseSign';
import { ProjectRowActions, ProjectRowPendingOverlay } from './ProjectRowActions';
import { ProjectRowName } from './ProjectRowFacts';
import { ProjectRowSign } from './ProjectRowSign';
import { ProjectRowTail } from './ProjectRowTail';
import { ProjectRowSplitMap } from './RowSplitMap';
import type { RowTotals } from './rowTotals';
import { useProjectRowState, type ProjectRowSignals } from './useProjectRowState';
import type { RowState } from '@/lib/rowState';
import { useProjectWorkStart } from '@/state/signals';

// The hub's data on a project row (HUBBR-16) exists only where the hub was read:
// its chunk loads then, never in a window without the hub.
const ProjectHubMark = lazy(async () => {
  const { ProjectHubMark: Mark } = await import('./ProjectHub');
  return { default: Mark };
});

export interface ProjectRowHeadProps {
  pp: string;
  paneId: string;
  name: string;
  lastActivity?: number | string | null;
  notificationCount: number;
  pinned?: boolean;
  allArchived: boolean;
  isExpanded: boolean;
  isProjectOpen: boolean;
  folderFilled: boolean;
  /** In a folder with nothing open: it has nothing to unfold. */
  hollow: boolean;
  isTouch: boolean;
  hubPresent: boolean;
  signals: ProjectRowSignals;
  totals: RowTotals;
  openCards: number;
  onToggle: () => void;
  onPressName: () => void;
  onContextMenu: (e: MouseEvent<HTMLDivElement>) => void;
  onCloseTab?: () => void;
  onForgetClosed?: () => void;
  onArchiveProject?: (projectPath: string, archive: boolean) => Promise<boolean>;
  onNewTopicInProject?: (projectPath: string) => void;
  onAddProjectPane?: (projectPath: string, type: PaneType, subType?: string) => void;
}

/**
 * The header of a project's row, drawn again only when something it says changes.
 *
 * The column adds up what every project holds at each event; compared by value, a
 * project whose sums came out the same stays as it is (FEEDCOST-11). The handlers
 * keep their identity (`useStableHandlers`), so comparing them costs nothing and
 * none is ever old.
 */
export const ProjectRowHead = memo(function ProjectRowHead(props: ProjectRowHeadProps) {
  // Two readings of every chat and its state, which answer at each event of any: here they wake one comparison.
  const state = useProjectRowState(props.signals);
  const since = useProjectWorkStart(props.pp);
  return <ProjectRowHeadView {...props} state={state} since={since} />;
}, sameJsonValue);

const ProjectRowHeadView = memo(function ProjectRowHeadView({
  pp, paneId, name, lastActivity, notificationCount, pinned, allArchived, isExpanded, isProjectOpen, folderFilled, hollow, isTouch, hubPresent,
  signals, totals, openCards, onToggle, onPressName, onContextMenu, onCloseTab, onForgetClosed, onArchiveProject, onNewTopicInProject, onAddProjectPane, state, since,
}: ProjectRowHeadProps & { state: RowState; since: number | undefined }) {
  // The commands write the project's label, which a rename changes without touching a prop.
  useProjectNames();
  const tr = useT();
  // The empty stretches of the row answer like the name.
  const pressName = (e: MouseEvent<HTMLElement>) =>
    e.currentTarget.closest(`.${ROW_CARD}`)?.querySelector<HTMLElement>('[data-testid^="project-toggle-"]')?.click();
  return (
    <LongPressRow
      // Held down it opens the menu of the right click (`LongPressRow`).
      isTouch={isTouch}
      data-tab-state={isProjectOpen ? 'open' : 'closed'}
      className={`group/proj ${ROW_CARD} ${ROW_WIDTH_SCOPE} flex items-center ${ROW_GAP} ${ROW_HEAD} ${ROW_PX} select-none ${allArchived ? ARCHIVED_ROW : ''} ${
        // Looking at the header is not having read the chats inside: what they still say comes in `signals.tier`.
        sidebarRowCard({ focused: folderFilled, tab: isProjectOpen ? 'open' : 'closed', inline: true })
      }`}
      data-attention={signals.tier ?? undefined}
      data-front={folderFilled || undefined}
      data-pinned={pinned ? 'true' : undefined}
      // It carries the key of its PANE (the encoded path), which is what a drop opens or moves.
      // Off under a finger: the native lift fights the long press for the same gesture.
      draggable={!isTouch}
      onDragStart={(e) => {
        e.dataTransfer.setData(DND_TYPES.PANEL_ID, paneId);
        rememberDraggedPane(paneId);
        e.dataTransfer.effectAllowed = 'move';
        // The folder under the name: two projects are often called alike.
        startDragPreview(e, {
          title: name,
          subtitle: pp,
          badges: notificationCount > 0 ? [String(notificationCount)] : [],
        });
      }}
      onContextMenu={onContextMenu}
    >
      <ProjectRowPendingOverlay projectPath={pp} paneId={paneId} />
      {/* Chevron is its own control — toggles the accordion ONLY (expand /
          collapse), never moves focus. Separating it from the name button
          means clicking the row to focus a project can't accidentally
          collapse it. */}
      {/* Name button:
          - not selected → FOCUS the project + EXPAND it (show children).
          - already selected → a repeat click TOGGLES the accordion, so
            clicking the current project again closes it (and re-opens it).
          The chevron always toggles regardless of selection.

          Under 768px the first tap only unfolds (the tree decides in `onPressName`):
          opening a project there closes the column, before its list could be read. */}
      {/* THE ARROW LEADS, in the column of every other row that opens. A folder's project with nothing open has
          nothing to unfold: the column stays empty, so its name sits on its siblings' (LAYOUT-48). Its box is the slot alone in the flow, and wider for the hand: 24 with a mouse (WCAG
          target size), 44 under a finger, laid over the row's own padding. */}
      {hollow ? <span aria-hidden="true" className={ROW_LEAD_SLOT} /> : (
        <button
          onClick={(e) => { e.stopPropagation(); onToggle(); }}
          className={`${ROW_CHEVRON_SLOT} coarse:h-11 coarse:-my-0.5 coarse:self-center text-app-text-secondary hover:text-app-text transition-colors ${ROW_CHEVRON_HIT} tap-expand-y`}
          data-testid={`project-chevron-${name}`}
          aria-label={tr(isExpanded ? 'sidebar.foldNamed' : 'sidebar.unfoldNamed', { name })}
          aria-expanded={isExpanded}
        >
          <FoldArrow open={isExpanded} />
        </button>
      )}
      {/* The name, its sign and the project's own marks have this stretch, all there is before the counts. */}
      <span className={`row-room relative flex min-w-0 flex-auto items-center self-stretch ${ROW_GAP}`}>
      <button
        onClick={onPressName}
        // Hugs its title (no `flex-1`), so the accordion arrow follows the
        // name instead of landing under the row actions that pass over the
        // trailing rail on hover. The filler after the arrow keeps the rest
        // of the row clickable as the name.
        // The button starts at the row's own edge (`-ml-2 pl-2`, the row's
        // `ROW_PX`): the 8px left of the name used to answer no click. The
        // name does not move, and the width cap gives the same 8px back.
        className={`flex items-center ${ROW_GAP} h-full min-w-0 shrink text-left ${TAB_LABEL} transition-colors`}
        title={pp}
        aria-label={tr('sidebar.projectNamed', { name })}
        data-testid={`project-toggle-${name}`}
      >
        {/* The real icon when the folder ships one (favicon, web manifest,
            <link rel=icon>, resolved by /api/projects/icon). A project
            without one gets NOTHING: the "no monograms" decision (the
            owner, 16/07, reconfirmed after the generated-tile experiment)
            says only a REAL icon earns the space - no letters, no tiles, no
            generic glyphs. It is also written at the top of
            {@link ProjectFavicon}.

            THERE WAS A DOT HERE, and it was a leftover. The placeholder (a
            hollow 6px dot) was born on 17/08, when the favicon had a box OF
            ITS OWN: back then it was the only thing reserving the width,
            and without it the name of an icon-less project started 22px
            left of the name of a project with an icon. On 27/08
            (d919c1823) the favicon moved into the shared slot below -
            `w-4.5`, ALWAYS drawn, full or empty - and from that moment
            it is THE BOX that holds the column. The dot was carried over
            unchanged and buys nothing any more: removing it moves no name
            by a pixel, it just leaves the slot empty. Reported on 02/09:
            "I see a random dot for the projects without a favicon". It was
            not random, it was ten days late. */}
        {/* IN THE SHARED SLOT, like every other leading glyph of the
            sidebar, AND ONLY WHEN THERE IS AN ICON (card 058ea722, 03/09:
            "the text and the accordion have a lot of useless space in
            between; it should be the minimum, and move only when there is
            the icon"). The empty box that kept an icon-less project in the
            same name column as one with an icon was that space. See
            `ProjectGlyphSlot` and `rowLeadGlyph.ts`. */}
        <ProjectGlyphSlot path={pp} />
        <ProjectRowName signals={signals} state={state} name={name} lastActivity={lastActivity} />
      </button>
      <ProjectRowSign signals={signals} state={state} name={name} atWork={totals.working} />
      {/* The empty stretch between the name and the counts answers like the name. Never under 8px: with none, the
          gaps it takes back drew the first sign over the last letters (LAYOUT-46). */}
      <span aria-hidden className="flex-1 self-stretch min-w-2 -mx-2" onClick={pressName} />
      <ProjectRowSplitMap projectPath={pp} />
      {/* What the project says beyond its state gives way to the name, a whole sign at a time (`.row-yield`). */}
      <span className={`${ROW_TRAIL} row-yield`} data-testid="project-signs">
        <ProjectPauseSign projectPath={pp} />
        {hubPresent && <Suspense fallback={null}><ProjectHubMark projectPath={pp} /></Suspense>}
        {pinned && (
          <span className="flex-shrink-0 flex items-center text-app-text-tertiary" title={tr('sidebar.pinned')} aria-label={tr('sidebar.pinned')}>
            <Pin size={12} />
          </span>
        )}
        <ElsewhereGlyph paneId={paneId} />
      </span>
      </span>
      {/* Only on an open project: on a shut one «add in here» opens a pane nobody sees. A finger has its own menu, in
          the rail. */}
      {!isTouch && isExpanded && (onNewTopicInProject || onAddProjectPane) && (
        <span className="row-add"><NewTabButton onNewTab={() => { onAddProjectPane?.(pp, 'browser'); }} triggerTitle={tr('sidebar.newInProject')} /></span>
      )}
      {/* Folded, the project says the most urgent state of what it hides, in their same signs. Open, they say it
          themselves one row below, and only what has no row there is said here. */}
      <ProjectRowTail
        signals={signals}
        state={state}
        since={since}
        name={name}
        totals={totals}
        onToggle={onToggle}
        openCards={openCards}
        onOpenBoard={onAddProjectPane ? () => onAddProjectPane(pp, 'kanban') : undefined}
        lastActivity={lastActivity}
      />
      <ProjectRowActions
        pp={pp}
        allArchived={allArchived}
        isTouch={isTouch}
        onCloseTab={onCloseTab}
        onForgetClosed={onForgetClosed}
        paneId={paneId}
        onArchiveProject={onArchiveProject}
        onNewTopicInProject={onNewTopicInProject}
        onAddProjectPane={onAddProjectPane}
      />
    </LongPressRow>
  );
}, sameJsonValue);
