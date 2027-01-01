/**
 * Tabs moved to another group by THIS window, until the server has the move.
 *
 * A hydrate takes the incoming panes whole. A window just opened draws from the
 * local copy before it has read the server, so a move made in that moment met a
 * first read older than itself: the tab went back to the group it had left, and
 * the save due half a second later wrote that over the move. «Riporta» was lost
 * that way, with the tab held by a window about to go (WINDOW-07).
 *
 * Only which group a tab is in is kept, and only until a save carries it: from
 * then on another client's move wins as before.
 */
import type { Pane, PaneState } from '../types';
import { DEFAULT_SPACE_ID } from '../types';

const spaceOf = (pane: Pick<Pane, 'spaceId'> | undefined): string => pane?.spaceId ?? DEFAULT_SPACE_ID;

/** Before an update is merged into `pane`: does it move the tab? */
export function noteMove(state: PaneState, pane: Pane, updates: Partial<Pane>): void {
  if ('spaceId' in updates && spaceOf(updates) !== spaceOf(pane)) (state.movedHere ??= {})[pane.id] = true;
}

/** Take the incoming panes, each moved one where it was put here. `true`: the server is owed a move. */
export function takePanes(state: PaneState, incoming: PaneState['panes']): boolean {
  const local = state.panes;
  state.panes = incoming;
  let owed = false;
  for (const id of Object.keys(state.movedHere ?? {})) {
    const mine = local[id];
    const theirs = incoming[id];
    if (!mine || (theirs && spaceOf(theirs) === spaceOf(mine))) delete state.movedHere![id];
    else if (theirs) {
      theirs.spaceId = mine.spaceId;
      owed = true;
    }
  }
  return owed;
}

/** The server took `sent`: a move it carries is no longer only ours. */
export function confirmMoves(state: PaneState, sent: unknown): void {
  const panes = (sent as { panes?: PaneState['panes'] } | null)?.panes ?? {};
  for (const id of Object.keys(state.movedHere ?? {})) {
    if (!state.panes[id] || (panes[id] && spaceOf(panes[id]) === spaceOf(state.panes[id]))) delete state.movedHere![id];
  }
}
