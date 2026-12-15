/**
 * Where the closed cards the capped read left on the server (`useBoardFeed`,
 * `olderDone`) go, so the board reads the same as when every one was loaded.
 *
 * With closed cards on screen the origin chips count every one of them by
 * owner and channel (`OriginFilterBar`), which no total can stand in for: the
 * board then loads them all, and so does the workflow view, which counts every
 * step. Until that answer lands the flat Done column adds the number to its
 * header and its "show more", and a page past the rows on hand asks for them
 * too. Where the number cannot be placed (a lane, a search match, the merged
 * column) the column adds nothing: a wrong number is worse than a short wait.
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
  /** The view: 'grid' / 'list' have status columns, 'workflow' counts every card, the rest list cards. */
  detail: string;
  /** The board is split in lanes, or drawn as one merged column. */
  grouped: boolean;
  single: boolean;
  filtersNarrow: boolean;
  /** How many shown columns hold closed cards (a workflow can split Done in stages). */
  doneColumns: number;
}

/** `column`: the number the flat Done column adds while they travel · `loadAll`: fetch them. */
export function routeUnloadedDone(v: UnloadedDoneView): { column: number; loadAll: boolean } {
  if (v.olderDone === 0) return { column: 0, loadAll: false };
  // The workflow view counts every card of every step, Done toggle or not.
  if (v.detail === 'workflow') return { column: 0, loadAll: true };
  // Done hidden: no view draws a closed card and the chips leave them out.
  if (!v.doneShown) return { column: 0, loadAll: false };
  const flatColumns = (v.detail === 'grid' || v.detail === 'list') && !v.grouped && !v.single;
  const placed = flatColumns && !v.filtersNarrow && v.doneColumns === 1;
  return { column: placed ? v.olderDone : 0, loadAll: true };
}

/** Fetches every closed card when the view cannot place the missing ones. `showAllDone` asks once per board. */
export function useLoadAllDone(loadAll: boolean, showAllDone: () => void): void {
  useEffect(() => {
    if (loadAll) showAllDone();
  }, [loadAll, showAllDone]);
}
