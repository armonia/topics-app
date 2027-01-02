import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { prefersReducedMotion } from '../lib/reducedMotion';

/**
 * Keeps the active tab of a strip that scrolls sideways in view: the tab bar
 * of the layout, and the bar of a topic's browser window. When the tab changes,
 * and when the strip narrows under it (a window minimized, a pane resized).
 *
 * The FIRST positioning (mount, reload) is instant: a strip that was scrolled
 * comes back scrolled instead of sliding over from 0, and a layout effect lands
 * it before the first paint. Later switches animate, unless the system asks for
 * reduced motion: the media queries in `index.css` switch off CSS transitions,
 * but a scroll driven from script never sees them
 * (`tests/e2e/reduced-motion-chrome-controls.spec.ts` measures both).
 *
 * The strip's OWN scrollLeft, never `element.scrollIntoView()`: a freshly
 * mounted tab can still be 0 wide when this runs, and the browser's walk up the
 * ancestors then escapes the strip onto a distant overflow-hidden ancestor,
 * scrolling whole panes out of view with no scrollbar to bring them back.
 *
 * Once the person scrolls the strip by hand it stays where they left it until
 * they change tab: a strip that narrows by itself must not pull them back.
 *
 * `activeSelector` finds the active tab inside the strip: null when there is
 * none, or when the strip is not on screen to be measured. `layoutPx` is the
 * width of all its tabs: on a first paint they are still shrinking to fit.
 */
export function useActiveTabInView(strip: RefObject<HTMLElement | null>, activeSelector: string | null, layoutPx = 0): void {
  /** The tab last brought into view: null until the first. */
  const shown = useRef<string | null>(null);
  const scrolledByHand = useRef(false);
  useEffect(() => {
    const container = strip.current;
    if (!container) return;
    const onHand = () => { scrolledByHand.current = true; };
    container.addEventListener('wheel', onHand, { passive: true });
    container.addEventListener('touchmove', onHand, { passive: true });
    return () => {
      container.removeEventListener('wheel', onHand);
      container.removeEventListener('touchmove', onHand);
    };
  }, [strip]);
  useLayoutEffect(() => {
    const container = strip.current;
    if (!activeSelector || !container) return;
    const changed = shown.current !== activeSelector;
    if (changed) scrolledByHand.current = false;
    const bringIntoView = (behavior: ScrollBehavior): boolean => {
      const tab = container.querySelector<HTMLElement>(activeSelector);
      if (!tab) return false;
      if (scrolledByHand.current) return true;
      const bar = container.getBoundingClientRect();
      const box = tab.getBoundingClientRect();
      if (box.left < bar.left) container.scrollBy({ left: box.left - bar.left, behavior });
      else if (box.right > bar.right) container.scrollBy({ left: box.right - bar.right, behavior });
      return true;
    };
    if (!bringIntoView(changed && shown.current !== null && !prefersReducedMotion() ? 'smooth' : 'auto')) return;
    shown.current = activeSelector;
    // Its width, not its first report: the observer answers once on `observe`, which would cut a smooth switch short.
    if (typeof ResizeObserver === 'undefined') return;
    let width = container.clientWidth;
    const resized = new ResizeObserver(() => {
      if (container.clientWidth === width) return;
      width = container.clientWidth;
      bringIntoView('auto');
    });
    resized.observe(container);
    return () => resized.disconnect();
  }, [strip, activeSelector, layoutPx]);
}
