/**
 * The board's commands on the title's bar (CHROME-UNDER-04). What finds and
 * decides comes first: the search, «For you», the views, the grouping and the
 * actions as the bar gets wider. Whatever has no room is in ONE sheet, whose
 * button says how many filters are in force; nothing scrolls sideways.
 */
import '../../lib/i18n-board-words';
import type { ReactNode } from 'react';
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
/** What the room past a step goes to, in this order: the search whole, the two goal buttons, the load and its folders, the projects as filters. */
const GOALS_ROOM = 60;
const LOAD_ROOM = 320;
const PROJECT_MENU = 90;
/** The search at the start of each step; it takes the room to spare first, up to its whole hint (KANBAN-SEARCH-ROOM-01). */
const SEARCH_FROM = [0, 144, 144, 200, 208] as const;
const SEARCH_WHOLE = 248;

type Named = (named: boolean) => ReactNode;

export function BoardCommands({ filters, onFiltersChange, tasks, mode, personName, doneShown, origins, scope, view, draw, group, goals, load, more, gear }: {
  filters: BoardFilters;
  onFiltersChange: (next: BoardFilters) => void;
  tasks: readonly BoardTask[];
  mode: 'project' | 'all';
  personName: string | null;
  doneShown: boolean;
  /** The view has cards to filter by who they are for. */
  origins: boolean;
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
    <OriginFilterBar tasks={tasks} doneShown={doneShown} filters={filters} onChange={onFiltersChange} personName={personName} part={part} wrap={part !== 'preset'} />
  );
  const project = <ProjectFilterPicker tasks={tasks} mode={mode} selectedIds={filters.projectId} onChange={(projectId) => onFiltersChange({ ...filters, projectId })} />;
  const braked = useBrakeShown();
  // There the board draws the search itself, on a row of its own.
  const phone = useLayoutMobile();
  return (
    <PaneCommands tiers={TIERS} reserve={braked ? BRAKE_ROOM : 0}>
      {(tier, spare) => {
        const search = <div className="flex w-full" style={tier ? { width: Math.min(SEARCH_WHOLE, SEARCH_FROM[tier]! + spare) } : undefined}><InlineFilters filters={filters} onFiltersChange={onFiltersChange} tasks={tasks} mode={mode} searchOnly /></div>;
        let left = tier > 2 ? spare - (SEARCH_WHOLE - SEARCH_FROM[tier]!) : 0;
        const take = (px: number) => { const fits = tier > 3 && left >= px; if (fits) left -= px; return fits; };
        const goalsOnBar = !!goals && take(GOALS_ROOM);
        const loadOnBar = take(LOAD_ROOM);
        return (
          <div data-testid="board-toolbar" className="flex items-center gap-1.5 [&>*]:shrink-0">
            {tier > 1 && scope}
            {tier > 0 && search}
            {tier > 2 && <div className="flex empty:hidden" style={{ width: PROJECT_MENU + Math.max(0, left) }}>{project}</div>}
            {tier > 0 && origin('preset')}
            {tier > 1 && view(false)}
            {tier > 3 && draw(false)}
            {tier > 2 && <>{group(false)}{goalsOnBar && goals}{loadOnBar && load}{more(false, tier > 3)}</>}
            {!phone && <BrakeChip short={tier === 0 && spare < NAME_ROOM} />}
            <CommandsMenu label={tr('board.sheet.title')} count={sheetFilterCount(filters)} testId="board-filters">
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
