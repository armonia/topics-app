import { useEffect, type RefObject } from 'react';

/** A strip that scrolls sideways follows the wheel of a plain mouse too, which only turns up and down. */
export function useStripWheel(strip: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      // A trackpad already says sideways by itself, and shift or a pinch mean something else.
      if (event.deltaX !== 0 || event.shiftKey || event.ctrlKey) return;
      el.scrollLeft += event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 16 : event.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    return () => el.removeEventListener('wheel', onWheel);
  }, [strip]);
}
