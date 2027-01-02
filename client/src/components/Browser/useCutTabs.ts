import { useLayoutEffect, type RefObject } from 'react';

/**
 * A tab that the edge of the strip cuts is marked (`data-cut`), and drawn faint and without its close: cut on the left
 * it left an × alone, and a click there closed a page nobody could read.
 */
export function useCutTabs(strip: RefObject<HTMLElement | null>, count: number): void {
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const read = () => {
      const box = el.getBoundingClientRect();
      for (const tab of el.children) {
        const r = tab.getBoundingClientRect();
        tab.toggleAttribute('data-cut', r.left < box.left - 1 || r.right > box.right + 1);
      }
    };
    read();
    const sizes = new ResizeObserver(read);
    for (const tab of [el, ...el.children]) sizes.observe(tab);
    el.addEventListener('scroll', read, { passive: true });
    return () => { sizes.disconnect(); el.removeEventListener('scroll', read); };
  }, [strip, count]);
}
