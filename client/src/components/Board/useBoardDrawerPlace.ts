/**
 * The open card as a place of the window's back and forward (NAV-TRAIL-01):
 * the board says which one it shows, and shows the one it is asked for.
 */
import { useEffect } from 'react';
import { forgetBoard, publishCard, takeAsked, useBoardDrawers } from '../../state/boardDrawer';

export function useBoardDrawerPlace({ board, card, title, show }: {
  board: string | null;
  /** The card in the drawer, or the one a link is still opening. */
  card: string | null;
  title: string | undefined;
  /** Stable: a state setter's worth of work. */
  show: (card: string | null) => void;
}): void {
  useEffect(() => { if (board) publishCard(board, card, title); }, [board, card, title]);
  useEffect(() => {
    if (!board) return;
    const answer = () => {
      const asked = takeAsked(board);
      if (asked) show(asked.card);
    };
    answer();
    const off = useBoardDrawers.subscribe((s, before) => { if (s.asked !== before.asked) answer(); });
    return () => { off(); forgetBoard(board); };
  }, [board, show]);
}
