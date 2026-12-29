/**
 * The closed cards the capped read left on the server (`useBoardFeed`,
 * `olderDone`), and where the board may count them.
 *
 * The flat Done column adds them to its header and its "show more", which asks
 * the server for the next page. Where the number cannot be placed (a lane, a
 * search match, the merged column) the column adds nothing, and with Done on
 * screen the board reads every closed card instead (`requireAllDone`): a filter
 * or a lane sees them all, and no number on screen is wrong.
 */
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
  /** Closed cards are on screen (the Done toggle). */
  doneShown: boolean;
  /** The view: only 'grid' and 'list' have status columns. */
  detail: string;
  /** The board is split in lanes, or drawn as one merged column. */
  grouped: boolean;
  single: boolean;
  filtersNarrow: boolean;
  /** How many shown columns hold closed cards (a workflow can split Done in stages). */
  doneColumns: number;
}

/** How many cards the flat Done column adds to what it holds. */
export function unloadedInDoneColumn(v: UnloadedDoneView): number {
  const flatColumns = (v.detail === 'grid' || v.detail === 'list') && !v.grouped && !v.single;
  return v.doneShown && flatColumns && !v.filtersNarrow && v.doneColumns === 1 ? v.olderDone : 0;
}
