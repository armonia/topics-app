/** Which page of the board is open. It opens on «Per te»: the choice of «Tutte le card» lasts as long as the window. */
import { useCallback, useState } from 'react';

export type BoardPage = 'foryou' | 'all';

const keyOf = (boardId: string) => `topics.board.page:${boardId}`;

const read = (boardId: string): BoardPage => {
  try { return globalThis.sessionStorage?.getItem(keyOf(boardId)) === 'all' ? 'all' : 'foryou'; } catch { return 'foryou'; }
};

export function useBoardPage(boardId: string): [BoardPage, (next: BoardPage) => void] {
  const [kept, setKept] = useState(() => ({ boardId, page: read(boardId) }));
  if (kept.boardId !== boardId) setKept({ boardId, page: read(boardId) });
  const set = useCallback((page: BoardPage) => {
    try { globalThis.sessionStorage?.setItem(keyOf(boardId), page); } catch { /* a private window */ }
    setKept({ boardId, page });
  }, [boardId]);
  return [kept.page, set];
}
