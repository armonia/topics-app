/**
 * «All cards» is left and found as it was: where every scroller of the board stood is kept while «For you» is open.
 * A scroller is found again by its place in the tree, which the same cards draw the same way.
 */
import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import type { BoardPage } from './useBoardPage';

interface Spot { path: number[]; top: number; left: number }

function spotsOf(host: Element): Spot[] {
  const pathOf = (el: Element) => {
    const path: number[] = [];
    for (let at = el; at !== host && at.parentElement; at = at.parentElement) path.unshift([...at.parentElement.children].indexOf(at));
    return path;
  };
  return [...host.querySelectorAll('*')].filter((el) => el.scrollTop || el.scrollLeft).map((el) => ({ path: pathOf(el), top: el.scrollTop, left: el.scrollLeft }));
}

export function useColumnsPlace(host: RefObject<HTMLElement | null>, page: BoardPage, setPage: (next: BoardPage) => void): (next: BoardPage) => void {
  const spots = useRef<Spot[]>([]);
  const go = useCallback((next: BoardPage) => {
    if (page === 'all' && next !== 'all' && host.current) spots.current = spotsOf(host.current);
    setPage(next);
  }, [host, page, setPage]);
  useLayoutEffect(() => {
    if (page !== 'all' || !spots.current.length) return;
    const put = () => {
      for (const spot of spots.current) {
        const el = spot.path.reduce<Element | undefined>((at, i) => at?.children[i], host.current ?? undefined);
        // `instant`: the columns row scrolls smoothly, and the board would open travelling.
        el?.scrollTo({ top: spot.top, left: spot.left, behavior: 'instant' });
      }
    };
    put();
    const frame = requestAnimationFrame(put);
    return () => cancelAnimationFrame(frame);
  }, [host, page]);
  return go;
}
