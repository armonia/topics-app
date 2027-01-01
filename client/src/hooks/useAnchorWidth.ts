import { useLayoutEffect, useState } from 'react';

/** The width of an element while it is on screen, for a menu as wide as the row it stands on. */
export function useAnchorWidth(anchor: HTMLElement | null): number {
  const [width, setWidth] = useState(() => anchor?.getBoundingClientRect().width ?? 0);
  useLayoutEffect(() => {
    if (!anchor) return;
    const measure = () => setWidth(anchor.getBoundingClientRect().width);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(anchor);
    return () => watch.disconnect();
  }, [anchor]);
  return width;
}
