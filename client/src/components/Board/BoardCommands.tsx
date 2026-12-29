/**
 * The board's commands on the title's bar (CHROME-UNDER-04). What finds and
 * decides comes first: the search, «For you», the views, the grouping and the
 * actions as the bar gets wider. Whatever has no room is in ONE sheet, whose
 * button says how many filters are in force; nothing scrolls sideways.
 */
import '../../lib/i18n-board-words';
import type { ComponentProps, ReactNode, RefObject } from 'react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { sheetFilterCount, type BoardFilters } from './constants';
import { InlineFilters } from './InlineFilters';
import { useLayoutMobile } from '../../hooks/useMobile';
import { BrakeChip } from './BrakeChip';
import { useBrakeShown } from './useBrakeShown';
import { OriginFilterBar } from './OriginFilterBar';
import { ProjectFilterPicker } from './ProjectFilterPicker';

/** Widths of the bar where the next group fits: the search, the views, the grouping with the actions, the rest. */
const TIERS = [560, 860, 1100, 1360] as const;
/** «Frenato» with its reason: a state, so it is on the bar before any command. */
const BRAKE_ROOM = 340;
/** The board's name and the one button, when only they and the brake are on the bar. */
const NAME_ROOM = 240;
/** What the room past a step goes to, in this order: the first project filter, the search whole, the two goal buttons, the load and its folders, the other projects. */
const GOALS_ROOM = 60;
const LOAD_ROOM = 320;
const PROJECT_MENU = 90;
const FIRST_PROJECT = 150;
/** The search at the start of each step. Beside the projects the row itself says who gives way (`useSearchRoom`, KANBAN-SEARCH-ROOM-01). */
const SEARCH_FROM = [0, 144, 144, 200, 208] as const;
const SEARCH_WHOLE = 248;

type Named = (named: boolean) => ReactNode;
type OriginFilters = ComponentProps<typeof OriginFilterBar>;

export function BoardCommands({ filters, onFiltersChange, tasks, mode, personName, doneShown, origins, unversioned, proposals, sheetButtonRef, panel, scope, view, draw, group, goals, load, more, gear }: {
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
}) {
  const tr = useT();
  const origin = (part: 'preset' | 'rest' | 'all') => origins && (
    <OriginFilterBar tasks={tasks} doneShown={doneShown} filters={filters} onChange={onFiltersChange} personName={personName} unversioned={unversioned} proposals={proposals} part={part} wrap={part !== 'preset'} />
  );
  const project = <ProjectFilterPicker tasks={tasks} mode={mode} selectedIds={filters.projectId} onChange={(projectId) => onFiltersChange({ ...filters, projectId })} />;
  const braked = useBrakeShown();
  // There the board draws the search itself, on a row of its own.
  const phone = useLayoutMobile();
  return (
    <PaneCommands tiers={TIERS} reserve={braked ? BRAKE_ROOM : 0}>
      {(tier, spare) => {
        // The projects stand beside the search, and share one room with it, from the third step of a board with more than one.
        const withProjects = tier > 2 && mode === 'all';
        let left = spare - (SEARCH_WHOLE - SEARCH_FROM[tier]!) - (withProjects ? FIRST_PROJECT : 0);
        const take = (px: number) => { const fits = tier > 3 && left >= px; if (fits) left -= px; return fits; };
        const goalsOnBar = !!goals && take(GOALS_ROOM);
        const loadOnBar = take(LOAD_ROOM);
        const searchWidth = Math.min(SEARCH_WHOLE, SEARCH_FROM[tier]! + spare);
        const rowWidth = withProjects ? SEARCH_WHOLE + FIRST_PROJECT + PROJECT_MENU + left : searchWidth;
        const search = <div className="flex w-full" style={tier ? { width: rowWidth } : undefined}><InlineFilters filters={filters} onFiltersChange={onFiltersChange} tasks={tasks} mode={mode} searchOnly={!withProjects} /></div>;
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
            {tier > 2 && <>{group(false)}{goalsOnBar && goals}{loadOnBar && load}{more(false, tier > 3)}</>}
            {!phone && <BrakeChip short={tier === 0 && spare < NAME_ROOM} />}
            <CommandsMenu label={tr('board.sheet.title')} count={count} testId="board-filters" buttonRef={sheetButtonRef} panel={panel}>
              <div className="flex flex-col gap-4 px-3 pb-3 pt-1">
                {tier === 0 && !phone && search}
                <SheetSection title={tr('board.sheet.show')}>
                  {tier < 2 && scope}
                  {origin(tier === 0 ? 'all' : 'rest')}
                  {tier < 3 && <div className="flex w-full empty:hidden">{project}</div>}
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

/** A group of the sheet; one that has nothing left to say on this bar goes with its name. */
function SheetSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="has-[>div:empty]:hidden">
      <h3 className="mb-1.5 text-compact font-medium text-app-text-secondary">{title}</h3>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </section>
  );
}
