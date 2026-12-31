/**
 * WHICH CARD EACH BOARD HAS OPEN, said outside the board (NAV-TRAIL-01). The
 * drawer is state of the board, and this window's back and forward have to know
 * it: an open card is a place, so back closes it instead of leaving the board.
 *
 * Two ways: a mounted board publishes its card here, and whoever wants another
 * one asks. A request made while the board is not drawn waits for it to mount.
 */
import { create } from 'zustand';
import { currentTaskTarget } from '../lib/openTaskLink';
import { getProjectPathFromPaneId } from './pane/adapters';
import { utilityPanelId } from './pane/adapters/utilityPanelId';

/** The board of every project; the others are named by their project's path. */
export const GLOBAL_BOARD = utilityPanelId('board');

interface Asked { card: string | null }
interface BoardDrawers {
  open: Readonly<Record<string, string | null>>;
  asked: Readonly<Record<string, Asked>>;
}

export const useBoardDrawers = create<BoardDrawers>(() => ({ open: {}, asked: {} }));

const without = <T>(from: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const { [key]: _gone, ...rest } = from;
  return rest;
};

/** The names of the cards seen open, for the list a held arrow shows. */
const titles = new Map<string, string>();
export const cardTitle = (id: string): string | undefined => titles.get(id);

/** The board a tab shows, or null when it shows none. */
export function boardOf(paneId: string, inner?: string): string | null {
  if (paneId === GLOBAL_BOARD) return GLOBAL_BOARD;
  return inner?.startsWith('kanban:') ? getProjectPathFromPaneId(paneId) : null;
}

export function publishCard(board: string, card: string | null, title?: string): void {
  if (card && title) titles.set(card, title);
  const { open } = useBoardDrawers.getState();
  if (open[board] !== card) useBoardDrawers.setState({ open: { ...open, [board]: card } });
}

export function forgetBoard(board: string): void {
  useBoardDrawers.setState((s) => ({ open: without(s.open, board) }));
}

/** The card open on a board. One not drawn yet will read it from the address, so here too. */
export function openCardOf(board: string): string | undefined {
  const known = useBoardDrawers.getState().open[board];
  if (known !== undefined) return known ?? undefined;
  return (board === GLOBAL_BOARD && currentTaskTarget()?.taskId) || undefined;
}

export function askForCard(board: string, card: string | null): void {
  useBoardDrawers.setState((s) => ({ asked: { ...s.asked, [board]: { card } } }));
}

/** The board answers a request, once. */
export function takeAsked(board: string): Asked | undefined {
  const { asked } = useBoardDrawers.getState();
  const mine = asked[board];
  if (mine) useBoardDrawers.setState({ asked: without(asked, board) });
  return mine;
}
