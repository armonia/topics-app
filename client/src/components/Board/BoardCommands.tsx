/**
 * The board's commands on the title's bar (CHROME-UNDER-04). What finds and
 * decides comes first: the search, «For you», the views, the grouping and the
 * actions as the bar gets wider. Whatever has no room is in ONE sheet, whose
 * button says how many filters are in force; nothing scrolls sideways.
 */
import '../../lib/i18n-board-words';
import { useEffect, useLayoutEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { registerFindFallback, useFindPaneId } from '../../state/findRegistry';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { sheetFilterCount, type BoardFilters } from './constants';
import { FilterReset, InlineFilters } from './InlineFilters';
import { useLayoutMobile } from '../../hooks/useMobile';
import { BrakeChip } from './BrakeChip';
import { useBrakeShown } from './useBrakeShown';
import { OriginFilterBar } from './OriginFilterBar';
import { ProjectFilterPicker } from './ProjectFilterPicker';
import { ZoomSlider } from './ZoomSlider';
import type { BoardZoomControl } from './useBoardZoom';

/** Widths of the bar where the next group fits: the search, the views, the grouping with the actions, the rest. */
const TIERS = [560, 860, 1100, 1360] as const;
/** On the board of every project the last step waits for the room of the first project filter too: a wider window never takes it back. */
const TIERS_ALL = [560, 860, 1100, 1480] as const;
/** «Frenato» with its reason: a state, so it is on the bar before any command. */
const BRAKE_ROOM = 340;
/** The board's name and the one button, when only they and the brake are on the bar. */
const NAME_ROOM = 240;
/** What the room past a step goes to, in this order: the first project filter, the search whole, the two goal buttons, the load and its folders, the board's zoom, the other projects. */
const GOALS_ROOM = 60;
const LOAD_ROOM = 320;
const ZOOM_ROOM = 340;
const PROJECT_MENU = 90;
const FIRST_PROJECT = 150;
/** Past the third step, the pixels that let the first project filter in beside the short hint; before them the projects are in the sheet. */
const PROJECTS_FROM = 80;
/** The search at the start of each step. Beside the projects the row itself says who gives way (`useSearchRoom`, KANBAN-SEARCH-ROOM-01). */
const SEARCH_FROM = [0, 144, 144, 200, 208] as const;
const SEARCH_WHOLE = 248;

type Named = (named: boolean) => ReactNode;
type OriginFilters = ComponentProps<typeof OriginFilterBar>;

export function BoardCommands({ filters, onFiltersChange, tasks, mode, personName, doneShown, origins, unversioned, proposals, sheetButtonRef, panel, scope, view, draw, group, goals, load, more, gear, zoom, onZoomOnBar }: {
  filters: BoardFilters;
  onFiltersChange: (next: BoardFilters) => void;
  tasks: readonly BoardTask[];
  mode: 'project' | 'all';
  personName: string | null;
  doneShown: boolean;
  /** The view has cards to filter by who they are for. */
  origins: boolean;
  unversioned?: OriginFilters['unversioned'];
  proposals?: OriginFilters['proposals'];
  sheetButtonRef: RefObject<HTMLButtonElement | null>;
  /** Which side panel the board shows (`CommandsMenu`). */
  panel: string;
  scope: ReactNode;
  view: Named;
  draw: Named;
  group: Named;
  goals: ReactNode;
  load: ReactNode;
  /** `worded`: the orchestrator says its name, on the bar only where there is room for it. */
  more: (named: boolean, worded: boolean) => ReactNode;
  gear: Named;
  /** The board's zoom, in the views with columns. It is always in sight: where the bar has no room for it the board draws it under the bar. */
  zoom?: BoardZoomControl;
  onZoomOnBar: (on: boolean) => void;
}) {
  const tr = useT();
  const origin = (part: 'preset' | 'rest' | 'all') => origins && (
    <OriginFilterBar tasks={tasks} doneShown={doneShown} filters={filters} onChange={onFiltersChange} personName={personName} unversioned={unversioned} proposals={proposals} part={part} wrap={part !== 'preset'} />
  );
  const project = <ProjectFilterPicker tasks={tasks} mode={mode} selectedIds={filters.projectId} onChange={(projectId) => onFiltersChange({ ...filters, projectId })} />;
  const braked = useBrakeShown();
  // There the board draws the search itself, on a row of its own.
  const phone = useLayoutMobile();
  // ⌘F on the board puts the cursor in its filter, which is the board's own search (FIND-02): the board registers no
  // finder, only this. The field is on the bar, outside the pane; on a narrow bar in the sheet, on a phone in the pane.
  const findPaneId = useFindPaneId();
  const searchBox = useRef<HTMLDivElement>(null);
  const openSheet = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!findPaneId) return;
    const field = () => (searchBox.current ?? document.querySelector(`[data-find-pane="${CSS.escape(findPaneId)}"]`))?.querySelector<HTMLInputElement>('[data-testid="filter-token-input"]');
    return registerFindFallback(findPaneId, () => {
      if (!field()) flushSync(() => openSheet.current?.());
      field()?.focus();
      field()?.select();
    });
  }, [findPaneId]);
  return (
    <PaneCommands tiers={mode === 'all' ? TIERS_ALL : TIERS} reserve={braked ? BRAKE_ROOM : 0}>
      {(tier, spare) => {
        // The projects stand beside the search, and share one room with it, from the third step of a board with more than one.
        const withProjects = mode === 'all' && (tier > 3 || (tier === 3 && spare >= PROJECTS_FROM));
        const from = SEARCH_FROM[tier]! + (mode === 'all' && tier > 3 ? TIERS_ALL[3] - TIERS[3] : 0);
        let left = spare - (SEARCH_WHOLE - from) - (withProjects ? FIRST_PROJECT : 0);
        const take = (px: number) => { const fits = tier > 3 && left >= px; if (fits) left -= px; return fits; };
        const goalsOnBar = !!goals && take(GOALS_ROOM);
        const loadOnBar = take(LOAD_ROOM);
        const zoomOnBar = !!zoom && take(ZOOM_ROOM);
        // One word in the search must not push the first project out: there the way to clear it is in the sheet.
        const resetInSheet = withProjects && tier === 3;
        // On the third step a board of every project leaves its place for the first project filter: until that comes in, the search has it.
        const searchWidth = mode === 'all' && tier === 3 ? SEARCH_WHOLE : Math.min(SEARCH_WHOLE, from + spare);
        const rowWidth = withProjects ? SEARCH_WHOLE + FIRST_PROJECT + PROJECT_MENU + left : searchWidth;
        const search = <div ref={searchBox} className="flex w-full" style={tier ? { width: rowWidth } : undefined}><InlineFilters filters={filters} onFiltersChange={onFiltersChange} tasks={tasks} mode={mode} searchOnly={!withProjects} resetInSheet={resetInSheet} /></div>;
        // The button says what is on where the bar does not show it: the projects, «For you», the cards of no version.
        const count = sheetFilterCount(withProjects ? { ...filters, projectId: [] } : filters)
          + (tier === 0 && !phone && filters.forYou ? 1 : 0) + (unversioned?.on ? 1 : 0);
        return (
          <div data-testid="board-toolbar" className="flex items-center gap-1.5 [&>*]:shrink-0">
            {tier > 1 && scope}
            {tier > 0 && search}
            {tier > 0 && origin('preset')}
            {tier > 1 && view(false)}
            {tier > 3 && draw(false)}
            {zoom && zoomOnBar && <ZoomOnBar {...zoom} onShown={onZoomOnBar} />}
            {tier > 2 && <>{group(false)}{goalsOnBar && goals}{loadOnBar && load}{more(false, tier > 3)}</>}
            {!phone && <BrakeChip short={tier === 0 && spare < NAME_ROOM} />}
            <CommandsMenu label={tr('board.sheet.title')} count={count} testId="board-filters" openRef={openSheet} buttonRef={sheetButtonRef} panel={panel}>
              <div className="flex flex-col gap-4 px-3 pb-3 pt-1">
                {tier === 0 && !phone && search}
                <SheetSection title={tr('board.sheet.show')}>
                  {tier < 2 && scope}
                  {origin(tier === 0 ? 'all' : 'rest')}
                  {!withProjects && <div className="flex w-full empty:hidden">{project}</div>}
                  {resetInSheet && <FilterReset filters={filters} onFiltersChange={onFiltersChange} named />}
                </SheetSection>
                <SheetSection title={tr('board.sheet.view')}>
                  {tier < 2 && view(true)}
                  {tier < 4 && draw(true)}
                  {tier < 3 && group(true)}
                </SheetSection>
                <SheetSection title={tr('board.sheet.more')}>{!loadOnBar && load}{tier < 3 && more(true, true)}{tier < 1 && gear(true)}</SheetSection>
              </div>
            </CommandsMenu>
            {tier > 0 && gear(false)}
          </div>
        );
      }}
    </PaneCommands>
  );
}

/** Says it is there before the paint, so the board never draws two of them, or none. */
function ZoomOnBar({ onShown, ...control }: BoardZoomControl & { onShown: (on: boolean) => void }) {
  useLayoutEffect(() => {
    onShown(true);
    return () => onShown(false);
  }, [onShown]);
  return <ZoomSlider {...control} />;
}

/** A group of the sheet; one that has nothing left to say on this bar goes with its name. */
function SheetSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="has-[>div:empty]:hidden">
      <h3 className="mb-1.5 text-compact font-medium text-app-text-secondary">{title}</h3>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </section>
  );
}
