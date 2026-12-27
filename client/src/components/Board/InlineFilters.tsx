import { useRef } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { filterFocusRingClass, TOOLBAR_CONTROL_H, TOOLBAR_ICON_W, toolbarGlyphClass, type BoardFilters } from './constants';
import { runInitiatorName } from './taskFilter';
import { FilterTokenField } from './FilterTokenField';
import { ProjectFilterPicker } from './ProjectFilterPicker';
import { useSearchRoom } from './useSearchRoom';

interface FilterPanelProps {
  filters: BoardFilters;
  onFiltersChange: (filters: BoardFilters) => void;
  tasks: readonly BoardTask[];
  mode: 'project' | 'all';
  /** The project picker sits in the sheet with the other filters. */
  searchOnly?: boolean;
  /** A tablet's bar: the reset is in the sheet too. */
  tablet?: boolean;
}

/** Something is on among the search field's axes and the project. */
const hasFieldFilters = (filters: BoardFilters) => filters.priority.length + filters.assignedTo.length + filters.projectId.length + filters.labels.length + filters.person.length + filters.computer.length + filters.initiator.length + filters.runComputer.length + (filters.text ? 1 : 0) > 0;

/** Clears the search field's axes and the project, and is there only when one is on; who follows the card and the
 *  channel have their own bar (`OriginFilterBar`) and stay. `named` spells it out, in the sheet. */
export function FilterReset({ filters, onFiltersChange, named = false }: Pick<FilterPanelProps, 'filters' | 'onFiltersChange'> & { named?: boolean }) {
  const tr = useT();
  if (!hasFieldFilters(filters)) return null;
  return (
    <button
      onClick={() => onFiltersChange({ ...filters, priority: [], assignedTo: [], text: '', projectId: [], labels: [], person: [], computer: [], initiator: [], runComputer: [] })}
      title={tr('board.filter.reset')}
      data-testid="filter-reset"
      // `h-6 w-6` and not `p-0.5`: a 12px icon with 2px of padding is a
      // 16px target, the smallest on the row. Same inset ring as the
      // shells: being the smallest target, it is also the one the global
      // offset outline overflows worst.
      className={`${named ? toolbarGlyphClass(true) : `grid ${TOOLBAR_CONTROL_H} ${TOOLBAR_ICON_W} shrink-0 place-items-center rounded`} ${filterFocusRingClass} text-app-text-muted hover:bg-black/5 dark:hover:bg-white/10 hover:text-app-text`}
    >
      <X className="h-3 w-3" />{named && tr('board.filter.reset')}
    </button>
  );
}

/** Filters shown INLINE in the board header. Built from the SAME picker primitive
 *  as the task composer (`Menu` chip + dropdown), just multi-select - no separate
 *  bespoke widgets. Priority/assignee/project have no "auto" entry: filtering by
 *  "let the agent decide" makes no sense, so it's dropped. */
export function InlineFilters({ filters, onFiltersChange, tasks, mode, searchOnly = false, tablet = false }: FilterPanelProps) {
  const tr = useT();
  const assignees = Array.from(new Set(tasks.map((t) => t.assignedTo).filter(Boolean) as string[])).sort();
  // Built from `lastActorPersonName`/`lastActorDeviceName` - the same
  // "options come from what is currently on the board" rule `assignees`
  // already follows. Empty on a board with no collaborator activity yet: the
  // catalogue simply does not offer a group with nothing in it (see
  // `buildFilterRows`, which drops an empty group by construction).
  const persons = Array.from(new Set(tasks.map((t) => t.lastActorPersonName).filter(Boolean) as string[])).sort();
  const computers = Array.from(new Set(tasks.map((t) => t.lastActorDeviceName).filter(Boolean) as string[])).sort();
  const initiators = Array.from(new Set(tasks.map(runInitiatorName).filter(Boolean))).sort();
  const runComputers = Array.from(new Set(tasks.map((t) => t.runComputerName).filter(Boolean) as string[])).sort();

  const rowRef = useRef<HTMLDivElement>(null);
  const projects = searchOnly || mode !== 'all' ? '' : Array.from(new Set(tasks.map((t) => t.projectId))).sort().join();
  const fit = useSearchRoom(rowRef, `${hasFieldFilters(filters)}|${projects}`);

  // The shell of every filter control lives in `constants.ts`: the search box
  // here, the labels chip below, the token field and the project picker all
  // wear it, and they name it - no local alias, so a grep for the shell finds
  // every control that wears it.

  return (
    /* `grow` and NOT `flex-1`: the filter row must reach the right-hand group
       when there is room, but its basis stays the CONTENT. With `flex-1`
       (basis 0) a crowded bar computed it as zero wide and its own chips ended
       up drawn over the neighbouring controls - the project strip gained space
       by taking it from the real filters. */
    <div ref={rowRef} className="relative flex min-w-0 grow items-center gap-1.5">
      {/* The search's two hints, drawn and unseen: their widths decide which one fits. Out of the field, which clips. */}
      {(['board.filter.allPlaceholder', 'board.filter.shortPlaceholder'] as const).map((key) => (
        <span key={key} data-search-hint="" aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 whitespace-pre text-mini">{tr(key)}</span>
      ))}
      {/* ONE field: text, priority, who-closes, kind and assignee, with the
          catalogue in its own dropdown. See `FilterTokenField.tsx`. The project
          keeps its own picker (it already has a search box and an inline chip
          strip), and the reset keeps its own button. */}
      <FilterTokenField
        value={{ priority: filters.priority, assignedTo: filters.assignedTo, text: filters.text, labels: filters.labels, person: filters.person, computer: filters.computer, initiator: filters.initiator, runComputer: filters.runComputer }}
        onChange={(next) => onFiltersChange({ ...filters, ...next })}
        assignees={assignees}
        persons={persons}
        computers={computers}
        initiators={initiators}
        runComputers={runComputers}
        fit={fit}
      />

      {!tablet && <FilterReset filters={filters} onFiltersChange={onFiltersChange} />}

      {/* PROJECT: the chip with the menu AND its suggestions, a single block.
          See `ProjectFilterPicker.tsx`. It sits at the end of the row because it
          is the only filter that grows: it takes the width that is left to push
          projects out of the menu, and when none is left the chip remains. */}
      {!searchOnly && <ProjectFilterPicker
        tasks={tasks}
        mode={mode}
        selectedIds={filters.projectId}
        onChange={(projectId) => onFiltersChange({ ...filters, projectId })}
      />}
    </div>
  );
}
