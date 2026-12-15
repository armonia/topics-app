/**
 * Where the closed cards the capped read left on the server (`useBoardFeed`,
 * `olderDone`) go, so the board reads the same as when every one was loaded.
 *
 * Only the flat Done column can stand in for them: its header and its "show
 * more" add the number, and a page that reaches past the rows on hand fetches
 * the rest (`nextColumnPage`). Everywhere else the number cannot be placed
 * (which lane, which owner, which search match?), and a wrong number is worse
 * than a slower read: those views load every closed card instead.
 */
import { useEffect } from 'react';
import type { BoardFilters } from './constants';

/** Does any filter decide which CLOSED cards show? Hiding in-progress cards never touches Done. */
export function filtersNarrowDone(f: BoardFilters): boolean {
  return !!f.text || f.priority.length > 0 || f.assignedTo.length > 0 || f.projectId.length > 0
    || f.labels.length > 0 || f.person.length > 0 || f.computer.length > 0 || f.initiator.length > 0
    || f.runComputer.length > 0 || !!f.owners?.length || !!f.channels?.length || !!f.needsMe || !!f.forYou;
}

export interface UnloadedDoneView {
  /** Closed cards left on the server. */
  olderDone: number;
  /** Closed cards are on screen at all (the Done toggle, or the archive). */
  doneShown: boolean;
  /** The view: 'grid' / 'list' have status columns, 'workflow' counts every column, the rest list cards. */
  detail: string;
  /** The board is split in lanes, or drawn as one merged column. */
  grouped: boolean;
  single: boolean;
  filtersNarrow: boolean;
  /** How many shown columns hold closed cards (a workflow can split Done in stages). */
  doneColumns: number;
}

/** `column`: the number the flat Done column adds · `workflow`: the same for the workflow counts · `loadAll`: fetch them. */
export function routeUnloadedDone(v: UnloadedDoneView): { column: number; workflow: number; loadAll: boolean } {
  if (v.olderDone === 0) return { column: 0, workflow: 0, loadAll: false };
  // The workflow view counts the whole flow before any filter: the total is enough.
  if (v.detail === 'workflow') return { column: 0, workflow: v.olderDone, loadAll: false };
  if (!v.doneShown) return { column: 0, workflow: 0, loadAll: false };
  const flatColumns = (v.detail === 'grid' || v.detail === 'list') && !v.grouped && !v.single;
  if (!flatColumns || v.filtersNarrow || v.doneColumns !== 1) return { column: 0, workflow: 0, loadAll: true };
  return { column: v.olderDone, workflow: 0, loadAll: false };
}

/** Fetches every closed card when the view cannot place the missing ones. `showAllDone` asks once per board. */
export function useLoadAllDone(loadAll: boolean, showAllDone: () => void): void {
  useEffect(() => {
    if (loadAll) showAllDone();
  }, [loadAll, showAllDone]);
}
