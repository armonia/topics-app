/**
 * A CARD HELD NEAR THE EDGE OF A LIST SCROLLS IT (CHROME-UNDER-04).
 *
 * dnd-kit measures the edge from the box of the scroller, and these boxes start
 * behind the title bar: of its zone at the top only a third was left below the
 * still head. It also stops while the pointer is in the gap between two cards,
 * because there it is over the column and the column is outside the scroller.
 * So these lists scroll from here, with dnd-kit's own zone and speed measured
 * on what the person sees; every other scroller stays with it (`canScroll`).
 */
import { useEffect } from 'react';
import { roomUnderBar } from '../../lib/contentUnderBar';

const LISTS = '.under-chrome-scroll';
/** dnd-kit's defaults: a fifth of the height, 10 px every 5 ms at the very edge. */
const ZONE = 0.2;
const PX_PER_MS = 2;

export const DRAG_AUTO_SCROLL = { canScroll: (el: Element) => !el.matches(LISTS) };

/** Signed px per ms for a pointer at `y` in a list seen from `top` to `bottom`; 0 away from the edges. */
export function edgeSpeed(y: number, top: number, bottom: number): number {
  const zone = (bottom - top) * ZONE;
  if (zone <= 0) return 0;
  if (y < top + zone) return -PX_PER_MS * Math.min(1, (top + zone - y) / zone);
  if (y > bottom - zone) return PX_PER_MS * Math.min(1, (y - bottom + zone) / zone);
  return 0;
}

function listAt(x: number, y: number): HTMLElement | null {
  const under = Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="kanban-board"] ${LISTS}`)).filter((el) => {
    const r = el.getBoundingClientRect();
    return el.scrollHeight > el.clientHeight && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  });
  // The innermost: a column inside a list.
  return under.at(-1) ?? null;
}

export function useDragEdgeScroll(dragging: boolean): void {
  useEffect(() => {
    if (!dragging) return;
    let at: { x: number; y: number } | null = null;
    // A card picked up near an edge stays there until it is moved towards it.
    let up = false;
    let down = false;
    let last = performance.now();
    let frame = 0;
    const move = (e: PointerEvent | TouchEvent) => {
      const p = 'touches' in e ? e.touches[0] : e;
      if (!p) return;
      if (at) { up ||= p.clientY < at.y; down ||= p.clientY > at.y; }
      at = { x: p.clientX, y: p.clientY };
    };
    const step = (now: number) => {
      // A frame that came late does not jump.
      const ms = Math.min(now - last, 32);
      last = now;
      const list = at && listAt(at.x, at.y);
      if (at && list) {
        const r = list.getBoundingClientRect();
        const speed = edgeSpeed(at.y, r.top + roomUnderBar(list), r.bottom);
        if (speed < 0 ? up : speed > 0 && down) list.scrollBy({ top: speed * ms, behavior: 'instant' });
      }
      frame = requestAnimationFrame(step);
    };
    window.addEventListener('pointermove', move, { capture: true, passive: true });
    window.addEventListener('touchmove', move, { capture: true, passive: true });
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move, { capture: true });
      window.removeEventListener('touchmove', move, { capture: true });
    };
  }, [dragging]);
}
