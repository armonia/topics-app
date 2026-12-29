/**
 * A cut line that slides to its end while the pointer rests on it.
 *
 * WHY `scrollLeft`. It moves the words without touching layout: `text-indent`
 * changes the intrinsic width, so the neighbours in a flex row move with it, and
 * a transform needs a wrapper around text nodes React owns.
 *
 * The attribute carries which edges hide text; `index.css` swaps the dots for a
 * fade there.
 */
import { MOTION } from './motion';

const ATTR = 'data-text-scroll';
/** A pace one can read along with. */
const PX_PER_SECOND = 40;

/** The frame loop of each moving line, so a second gesture takes over from the first. */
const running = new WeakMap<Element, number>();

/**
 * A line sliding is not the page scrolling. The app listens to `scroll` on the
 * window to move menus, cancel long presses and interrupt board motion; this is
 * registered when the module loads, before any of them, and keeps ours out.
 */
if (typeof window !== 'undefined') {
  window.addEventListener('scroll', (e) => {
    if (e.target instanceof Element && e.target.hasAttribute(ATTR)) e.stopImmediatePropagation();
  }, { capture: true, passive: true });
}

function paint(line: HTMLElement, offset: number, max: number, fades: boolean, sign: number): void {
  line.scrollLeft = offset * sign;
  const [before, after] = sign > 0 ? ['left', 'right'] : ['right', 'left'];
  const edges = [offset >= 1 && before, offset < max - 1 && after].filter(Boolean);
  const value = !fades ? 'plain' : edges.length === 2 ? 'both' : edges[0] || 'plain';
  if (line.getAttribute(ATTR) !== value) line.setAttribute(ATTR, value);
}

function loop(line: HTMLElement, step: (elapsed: number) => boolean): void {
  cancelAnimationFrame(running.get(line) ?? 0);
  let start: number | null = null;
  const tick = (now: number) => {
    start ??= now;
    if (!line.isConnected) running.delete(line);
    else if (step(now - start)) running.set(line, requestAnimationFrame(tick));
  };
  running.set(line, requestAnimationFrame(tick));
}

/** Slides `line` to its end and calls `onEnd` there. Returns the way back to the start. */
export function startTextScroll(line: HTMLElement, onEnd: () => void): () => void {
  const style = getComputedStyle(line);
  const sign = style.direction === 'rtl' ? -1 : 1;
  // A chip that paints its own box would lose its edges in the fade.
  const fades = style.backgroundColor === 'rgba(0, 0, 0, 0)' || style.backgroundColor === 'transparent';
  const from = Math.abs(line.scrollLeft);
  loop(line, (elapsed) => {
    const max = line.scrollWidth - line.clientWidth;
    const offset = Math.min(max, from + (elapsed / 1000) * PX_PER_SECOND);
    paint(line, offset, max, fades, sign);
    if (offset < max) return true;
    onEnd();
    return false;
  });

  return () => {
    const back = Math.abs(line.scrollLeft);
    loop(line, (elapsed) => {
      const left = back * (1 - Math.min(1, elapsed / MOTION.base)) ** 3;
      if (left >= 1) {
        paint(line, left, line.scrollWidth - line.clientWidth, fades, sign);
        return true;
      }
      // The attribute outlives the last movement by a frame: its `scroll` event is still on the way.
      if (line.scrollLeft !== 0) {
        paint(line, 0, line.scrollWidth - line.clientWidth, fades, sign);
        return true;
      }
      line.removeAttribute(ATTR);
      running.delete(line);
      return false;
    });
  };
}

/**
 * The lines of one text (a name and what is under it): one start, one pace, each
 * stops at its own end, `onEnd` when the last one is there, and one way back.
 */
export function startTextScrolls(lines: readonly HTMLElement[], onEnd: () => void): () => void {
  let left = lines.length;
  const backs = lines.map((line) => startTextScroll(line, () => { left -= 1; if (left === 0) onEnd(); }));
  return () => { for (const back of backs) back(); };
}
