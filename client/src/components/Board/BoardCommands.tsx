/**
 * The board's commands on the title's bar (CHROME-UNDER-04): the two pages («For you» and all cards), the search,
 * and on all cards the project and «⋯», where everything else is. «For you» has no other command. Nothing scrolls sideways.
 */
import '../../lib/i18n-board-words';
import { useEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { registerFindFallback, useFindPaneId } from '../../state/findRegistry';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { sheetFilterCount, type BoardFilters } from './constants';
import { InlineFilters } from './InlineFilters';
import { useLayoutMobile } from '../../hooks/useMobile';
import { BrakeChip } from './BrakeChip';
import { useBrakeShown } from './useBrakeShown';
import { OriginFilterBar } from './OriginFilterBar';
import { ProjectFilterPicker } from './ProjectFilterPicker';
import { PageSwitch, type BoardPage } from './forYou/PageSwitch';
import { SystemNoticeBar } from '../System/SystemNoticeBar';

/** Widths of the bar where the next one fits: the search, then the project beside it. */
const TIERS = [430, 640] as const;
/** «Frenato» with its reason: a state, so it is on the bar before any command. */
const BRAKE_ROOM = 340;
/** The board's name and the one button, when only they and the brake are on the bar. */
const NAME_ROOM = 240;
const SEARCH_WIDTH = 224;
/*
 * On a strip of tabs the room counts the title's own (160), which there is the tabs': the names are never cut for a
 * command, so each one waits for what is really free. The two pages with «⋯» take 220, and the search, or the project,
 * 180 more than on a bar with a title.
 */
const STRIP_PAGES_FROM = 380;
const STRIP_EXTRA = 180;

type Named = (named: boolean) => ReactNode;
type OriginFilters = ComponentProps<typeof OriginFilterBar>;

export function BoardCommands({ page, onPage, filters, onFiltersChange, tasks, mode, personName, doneShown, origins, unversioned, proposals, sheetButtonRef, panel, scope, view, draw, group, goals, load, more, gear }: {
  page: BoardPage;
  onPage: (next: BoardPage) => void;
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
    <PaneCommands tiers={TIERS} reserve={braked ? BRAKE_ROOM : 0}>
      {(tier, spare, strip) => {
        const all = page === 'all';
        // Where the tabs leave no room for them, the two pages are the first thing in the sheet.
        const pagesOnBar = !phone && (!strip || tier > 0 || spare >= STRIP_PAGES_FROM);
        const searchOnBar = tier > 0 && (!strip || tier > 1 || spare >= STRIP_EXTRA);
        const search = <div ref={searchBox} className="flex w-full" style={searchOnBar ? { width: SEARCH_WIDTH } : undefined}><InlineFilters filters={filters} onFiltersChange={onFiltersChange} tasks={tasks} mode={mode} searchOnly /></div>;
        const projectOnBar = all && mode === 'all' && tier > 1 && (!strip || spare >= STRIP_EXTRA);
        const count = all ? sheetFilterCount(projectOnBar ? { ...filters, projectId: [] } : filters) + (unversioned?.on ? 1 : 0) : 0;
        // «For you» keeps the menu only where the bar has no room for its two things, the pages and the search.
        const menu = all || (!phone && !(pagesOnBar && searchOnBar));
        return (
          <div data-testid="board-toolbar" className="flex items-center gap-2 [&>*]:shrink-0">
            {pagesOnBar && <PageSwitch page={page} onPage={onPage} />}
            {searchOnBar && search}
            {projectOnBar && <div className="flex">{project}</div>}
            {!phone && <BrakeChip short={tier === 0 && spare < NAME_ROOM} />}
            {phone && page === 'foryou' && <SystemNoticeBar sign />}
            {menu && <CommandsMenu label={tr('board.sheet.title')} count={count} testId="board-filters" openRef={openSheet} buttonRef={sheetButtonRef} panel={panel} icon={<MoreHorizontal className="h-4 w-4" aria-hidden="true" />}>
              <div className="flex flex-col gap-4 px-3 pb-3 pt-1">
                {!phone && !pagesOnBar && <div className="flex empty:hidden"><PageSwitch page={page} onPage={onPage} /></div>}
                {!searchOnBar && !phone && search}
                <SheetSection title={tr('board.sheet.show')}>
                  {all && scope}
                  {all && origin('all')}
                  {all && !projectOnBar && <div className="flex w-full empty:hidden">{project}</div>}
                </SheetSection>
                <SheetSection title={tr('board.sheet.view')}>
                  {all && view(true)}
                  {all && draw(true)}
                  {all && group(true)}
                </SheetSection>
                <SheetSection title={tr('board.sheet.more')}>{all && goals}{all && load}{all && more(true, true)}{all && gear(true)}</SheetSection>
              </div>
            </CommandsMenu>}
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
