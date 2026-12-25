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
