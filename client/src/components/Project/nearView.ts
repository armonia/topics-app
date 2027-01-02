/**
 * Which rows of a long tree are near what the person sees.
 *
 * A home folder opens with a thousand rows. Each one drawn whole is its icon and the
 * commands that only a hover shows, 21 elements; kept for every project open and drawn
 * again at every change of the folder, they were the climb in the window's memory. A
 * row far from the view keeps its place, its height and its name (the search in the
 * pane and the scroll to a path still find it) and is completed before it is reached.
 */
import { useEffect, useState, type RefObject } from 'react';

/** A row is completed this far from the view: more than a turn of the wheel. */
const AHEAD = '800px 0px';
/** The rows at the top of a list are whole from the first drawing: nothing of them comes in late. */
export const WHOLE_AT_FIRST = 40;

const observers = new WeakMap<Element, IntersectionObserver>();
const rows = new WeakMap<Element, (near: boolean) => void>();

/**
 * What really scrolls. In the column of a project the tree has the style of a scroller and
 * is as tall as all its rows: the one that scrolls is the island around it. Read from the
 * styles and not from the heights, which are zero in a tab that is not shown.
 */
function scrollerOf(tree: Element): Element {
  let found = tree;
  for (let el = tree.parentElement; el; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === 'auto' || overflowY === 'scroll') found = el;
    else if (overflowY !== 'visible') break;
  }
  return found;
}

function observerOf(tree: Element): IntersectionObserver {
  let observer = observers.get(tree);
  if (!observer) {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        // In a tab that is not shown a row has no size: it stays as it is, or it would blink on return.
        if (entry.boundingClientRect.height) rows.get(entry.target)?.(entry.isIntersecting);
      }
    }, { root: scrollerOf(tree), rootMargin: AHEAD });
    observers.set(tree, observer);
  }
  return observer;
}

export function useNearView(row: RefObject<Element | null>, first: boolean): boolean {
  const [near, setNear] = useState(first || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = row.current;
    const tree = el?.closest('[role="tree"]');
    if (!el || !tree || typeof IntersectionObserver === 'undefined') return;
    const observer = observerOf(tree);
    rows.set(el, setNear);
    observer.observe(el);
    return () => { observer.unobserve(el); rows.delete(el); };
  }, [row]);
  return near;
}
