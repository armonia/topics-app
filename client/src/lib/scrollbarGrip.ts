import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { edgeGrip } from './edgeGrip';
import { prefersReducedMotion } from './reducedMotion';
import { ROW_INSET } from './selectionStyles';

/**
 * The hand on the sidebar's scrollbar (`ScrollThumb`), given to the strip that
 * resizes the column: both live on the column's right edge, and the strip is
 * the one on top. Half of its 12px is the column's margin and half is past the
 * edge, so it is wide enough to grab and covers no card.
 *
 * On the thumb a drag scrolls. On the rest of the rail a click pages towards
 * the pointer, as on macOS, and a drag still resizes: over a native pane the
 * margin is the only part of the strip that gets the mouse.
 */

/** A press that moved less than this is a click. */
const CLICK_SLOP_PX = 3;

interface Bar { rail: HTMLElement; scroller: HTMLElement; thumb: DOMRect; onThumb: boolean }

// By class name first: the engine keeps that short list between two changes of the page, while a selector walks
// every node of every open chat, and this is asked at each move of the mouse on the strip.
const rails = (): HTMLElement[] =>
  Array.from(document.getElementsByClassName('scroll-rail') as HTMLCollectionOf<HTMLElement>)
    .filter((rail) => rail.matches('[data-sidebar] .scroll-rail[data-overflows]'));

/** The scrollbar at this height, the one of a pinned strip before the column's. */
function barAt(y: number, among = rails()): Bar | null {
  for (const rail of among) {
    const box = rail.getBoundingClientRect();
    const thumb = rail.firstElementChild?.getBoundingClientRect();
    if (!thumb || y < box.top || y > box.bottom) continue;
    return { rail, scroller: rail.previousElementSibling as HTMLElement, thumb, onThumb: y >= thumb.top && y <= thumb.bottom };
  }
  return null;
}

function drag({ rail, scroller, thumb }: Bar, from: number): void {
  const start = scroller.scrollTop;
  const perPx = (scroller.scrollHeight - scroller.clientHeight) / (rail.clientHeight - thumb.height);
  const stop = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', stop);
    rail.removeAttribute('data-held');
    document.body.style.userSelect = '';
  };
  const move = (e: MouseEvent) => {
    // The release can be lost over a native pane.
    if (e.buttons === 0) stop();
    else scroller.scrollTop = start + (e.clientY - from) * perPx;
  };
  rail.setAttribute('data-held', '');
  document.body.style.userSelect = 'none';
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', stop);
}

/** A press on the thumb itself, reachable only beside a native page. */
export function gripThumb(e: ReactMouseEvent<HTMLElement>): void {
  const box = e.currentTarget.getBoundingClientRect();
  const bar = e.button === 0 ? barAt(box.top + box.height / 2) : null;
  if (!bar) return;
  e.preventDefault();
  drag(bar, e.clientY);
}

/**
 * A native page is drawn over the DOM and takes the mouse: where one starts
 * within the strip's outer half, that half cannot be pressed. The thumb then
 * answers on the 6px inside the column too, so the whole grip stays 12px.
 */
export function markNativeBeside(rail: HTMLElement): void {
  const edge = rail.closest('[data-sidebar]')?.getBoundingClientRect().right ?? 0;
  const beside = Array.from(document.querySelectorAll('[data-native-browser-slot]')).some((slot) => {
    const box = slot.getBoundingClientRect();
    return box.width > 0 && box.left < edge + ROW_INSET && box.right > edge;
  });
  rail.toggleAttribute('data-native-beside', beside);
}

let pressed = { x: 0, y: 0 };

/** What the resize strip does, with the scrollbar's share taken out of the mouse's. */
export function edgeStripHandlers(startResize: (e: ReactPointerEvent<HTMLElement>) => void, toggleColumn: () => void) {
  const barInMargin = (e: ReactMouseEvent): Bar | null => {
    const bar = barAt(e.clientY);
    return bar && e.clientX <= bar.rail.getBoundingClientRect().right + 1 ? bar : null;
  };
  return {
    ...edgeGrip('x', (e) => {
      if (e.button !== 0 || (e.pointerType === 'mouse' && barAt(e.clientY)?.onThumb)) return;
      startResize(e);
    }),
    onMouseDown: (e: ReactMouseEvent) => {
      e.preventDefault();
      if (e.button !== 0) return;
      pressed = { x: e.clientX, y: e.clientY };
      const bar = barAt(e.clientY);
      if (bar?.onThumb) drag(bar, e.clientY);
    },
    onClick: (e: ReactMouseEvent) => {
      if (Math.abs(e.clientX - pressed.x) > CLICK_SLOP_PX || Math.abs(e.clientY - pressed.y) > CLICK_SLOP_PX) return;
      const bar = barInMargin(e);
      if (!bar || bar.onThumb) return;
      const page = bar.rail.clientHeight * 0.9 * (e.clientY < bar.thumb.top ? -1 : 1);
      bar.scroller.scrollBy({ top: page, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    },
    // Two quick pages are not a double click on the edge.
    onDoubleClick: (e: ReactMouseEvent) => { if (!barInMargin(e) && !barAt(e.clientY)?.onThumb) toggleColumn(); },
    onMouseMove: (e: ReactMouseEvent<HTMLElement>) => {
      const all = rails();
      const bar = barAt(e.clientY, all);
      e.currentTarget.toggleAttribute('data-on-thumb', !!bar?.onThumb);
      for (const rail of all) rail.toggleAttribute('data-hovered', rail === bar?.rail);
    },
    onMouseLeave: () => { for (const rail of rails()) rail.removeAttribute('data-hovered'); },
  };
}
