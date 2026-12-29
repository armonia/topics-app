import { useEffect, useState, type RefObject } from 'react';

/** What the bar over a pane covers of it: an element under there is not in view. */
const TOP_CHROME_PX = 40;

/** Is the whole of `el` readable in `pane`, once what floats over its foot (`coveredBelow` px) is taken off? */
export function useWholeInView(el: HTMLElement | null, pane: RefObject<HTMLElement | null>, coveredBelow: number): boolean {
  const [seen, setSeen] = useState<{ el: HTMLElement; whole: boolean } | null>(null);
  const below = Math.max(0, Math.round(coveredBelow));
  useEffect(() => {
    if (!el || !pane.current) return;
    const watch = new IntersectionObserver(
      (entries) => { const last = entries.at(-1); if (last) setSeen({ el, whole: last.intersectionRatio >= 0.98 }); },
      { root: pane.current, rootMargin: `-${TOP_CHROME_PX}px 0px -${below}px 0px`, threshold: [0, 0.9, 0.98, 1] },
    );
    watch.observe(el);
    return () => watch.disconnect();
  }, [el, pane, below]);
  return !!el && seen?.el === el && seen.whole;
}
