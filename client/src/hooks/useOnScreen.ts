import { useEffect, useState, type RefObject } from 'react';

/** Is the element drawn on screen? A page kept alive behind another tab is not (`display: none` has no box). */
export function useOnScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver((entries) => { setOn(entries[entries.length - 1]!.isIntersecting); });
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return on;
}

/**
 * Does the element have a box? False behind another tab (`display: none`), true when it is only scrolled out of
 * sight, so what stands beside it keeps its figures. The ref is a callback: the element may come after the first render.
 */
export function useDrawn(): [boolean, (el: HTMLElement | null) => void] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [drawn, setDrawn] = useState(true);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => { setDrawn(el.getClientRects().length > 0); });
    watch.observe(el);
    return () => watch.disconnect();
  }, [el]);
  return [drawn, setEl];
}
