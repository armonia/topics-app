/**
 * The closed cards the capped read left on the server (`useBoardFeed`,
 * `olderDone`), and where the board may count them.
 *
 * The cap holds only while no view draws a closed card: Done hidden, outside
 * the workflow view. With Done on screen the board reads every closed card, as
 * it always did, so the origin chips, the search and the filters see them all.
 * In the moment between Done coming on screen and that full read landing, the
 * flat Done column adds the missing ones to its header and its "show more".
 * Where the number cannot be placed (a lane, a search match, the merged column)
 * the column adds nothing: a wrong number is worse than a short wait.
 */
import type { BoardFilters } from './constants';

/** Does any filter decide which CLOSED cards show? Hiding in-progress cards never touches Done. */
export function filtersNarrowDone(f: BoardFilters): boolean {
  return !!f.text || f.priority.length > 0 || f.assignedTo.length > 0 || f.projectId.length > 0
    || f.labels.length > 0 || f.person.length > 0 || f.computer.length > 0 || f.initiator.length > 0
    || f.runComputer.length > 0 || !!f.owners?.length || !!f.channels?.length || !!f.needsMe || !!f.forYou;
}

/** Does a filter search the closed cards by what they say (text, priority, labels...)? Then the capped rows are not the board: every closed card is read. */
export function filtersSearchDone(f: BoardFilters): boolean {
  return !!f.text || f.priority.length > 0 || f.assignedTo.length > 0 || f.projectId.length > 0
    || f.labels.length > 0 || f.person.length > 0 || f.computer.length > 0 || f.initiator.length > 0
    || f.runComputer.length > 0;
}

/**
 * Must the board read every closed card? Done on screen, and either a search over them
 * or a view that cannot say how many are left out (a lane, the merged column, the
 * workflow's stages). The flat Done column does not: it draws the newest, says how many
 * more there are and reads them when asked, and the origin chips count the rest from
 * the server's groups (`doneOrigins`).
 */
export function doneNeedsFullRead(v: UnloadedDoneView, searching: boolean): boolean {
  if (!v.doneShown || v.olderDone <= 0) return false;
  return searching || unloadedInDoneColumn({ ...v, filtersNarrow: false }) === 0;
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

/** How many cards the flat Done column adds to what it holds, while the full read travels. */
export function unloadedInDoneColumn(v: UnloadedDoneView): number {
  const flatColumns = (v.detail === 'grid' || v.detail === 'list') && !v.grouped && !v.single;
  return v.doneShown && flatColumns && !v.filtersNarrow && v.doneColumns === 1 ? v.olderDone : 0;
}
