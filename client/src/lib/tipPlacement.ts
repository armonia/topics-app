/**
 * Where a hint goes: always right beside the thing it speaks of, so that one is
 * never in doubt about what it names. Among the four sides it takes the one that
 * hides the least, sliding along that side to step clear of a word or a button.
 */
import { ROW } from './hoverText';

export interface Box { left: number; top: number; right: number; bottom: number }
export interface Spot { left: number; top: number }

/** The distance from the element, on every side. */
const GAP = 6;
const MARGIN = 8;
const SLIDE_STEP = 12;
/** However far it slides, this much of the hint still faces the element. */
const FACING_PX = 8;
/** Wider than this, an element is a row: the hint follows the pointer, not the middle. */
const WIDE_PX = 320;
/** Taller than this, the control around the element is a card, not a line one is pointing at. */
const LINE_PX = 48;

const CONTROL_COST = 8;
/** One on the element's own line is where the pointer goes next: worth more than
 *  the words of a tile below, or in a head row the hint sits on the next icon. */
const SAME_LINE_COST = 64;
const INK_COST = 2;

const CONTROL = `${ROW}, input, textarea, select, [role="switch"], [role="checkbox"], [role="radio"], [role="slider"]`;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max));
const meets = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Positions along a side: the ideal one, then alternately further away, all still facing [from, to]. */
function slides(ideal: number, size: number, from: number, to: number, room: number): number[] {
  const facing = Math.min(FACING_PX, to - from);
  const min = Math.max(MARGIN, from + facing - size);
  const max = Math.min(room - MARGIN - size, to - facing);
  if (min > max) return [];
  const start = clamp(ideal, min, max);
  const out = [start];
  for (let d = SLIDE_STEP; start - d >= min || start + d <= max; d += SLIDE_STEP) {
    if (start + d <= max) out.push(start + d);
    if (start - d >= min) out.push(start - d);
  }
  return out;
}

/** `cost` prices a box; it may stop counting once past `limit`. */
export function placeTip({ anchor, line = anchor, tip, pointer, view, cost }: {
  anchor: Box;
  /** The row the anchor sits in: the hint goes past it, not over it. */
  line?: Box;
  tip: { width: number; height: number };
  pointer: { x: number; y: number };
  view: { width: number; height: number };
  cost: (box: Box, limit: number) => number;
}): Spot {
  const wide = anchor.right - anchor.left > WIDE_PX;
  const middle = wide ? clamp(pointer.x, anchor.left, anchor.right) : (anchor.left + anchor.right) / 2;
  const across = slides(middle - tip.width / 2, tip.width, anchor.left, anchor.right, view.width);
  const down = slides((anchor.top + anchor.bottom - tip.height) / 2, tip.height, anchor.top, anchor.bottom, view.height);

  const sides: Spot[][] = [
    across.map((left) => ({ left, top: line.bottom + GAP })),
    across.map((left) => ({ left, top: line.top - tip.height - GAP })),
    down.map((top) => ({ left: anchor.right + GAP, top })),
    down.map((top) => ({ left: anchor.left - tip.width - GAP, top })),
  ];

  let best: Spot | null = null;
  let bestCost = Infinity;
  for (const side of sides) {
    for (const [i, spot] of side.entries()) {
      const box = { ...spot, right: spot.left + tip.width, bottom: spot.top + tip.height };
      if (box.left < MARGIN || box.top < MARGIN || box.right > view.width - MARGIN || box.bottom > view.height - MARGIN) continue;
      if (meets(box, line) || meets(box, anchor)) continue;
      // A step aside has to earn its place.
      const c = i / 100 + cost(box, bestCost);
      if (c < bestCost) { best = spot; bestCost = c; }
    }
    if (bestCost === 0) break;
  }
  if (best) return best;
  // An element that fills the window has no outside: the hint stands by the pointer.
  const at = { left: pointer.x - 4, right: pointer.x + 4, top: pointer.y - 12, bottom: pointer.y + 12 };
  const top = at.bottom + GAP + tip.height > view.height - MARGIN ? at.top - GAP - tip.height : at.bottom + GAP;
  return { left: clamp(pointer.x - tip.width / 2, MARGIN, view.width - tip.width - MARGIN), top };
}

/** Prices a box by what it would hide: every control it touches, and the words and glyphs under it. */
export function coverCost(owner: Element): (box: Box, limit: number) => number {
  const own = owner.getBoundingClientRect();
  return (box, limit) => {
    let sum = 0;
    const counted = new Set<Element>();
    const cols = Math.ceil((box.right - box.left) / 16);
    const rows = Math.ceil((box.bottom - box.top) / 10);
    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) {
        const hit = document.elementFromPoint(
          box.left + ((box.right - box.left) * c) / cols,
          box.top + ((box.bottom - box.top) * r) / rows,
        );
        if (!hit) continue;
        if (hasOwnText(hit) || hit.closest('svg, img, canvas, video')) sum += INK_COST;
        const control = hit.closest(CONTROL);
        if (control && !counted.has(control) && !control.contains(owner)) {
          counted.add(control);
          const at = control.getBoundingClientRect();
          const middle = (at.top + at.bottom) / 2;
          sum += middle > own.top && middle < own.bottom ? SAME_LINE_COST : CONTROL_COST;
        }
        if (sum >= limit) return sum;
      }
    }
    return sum;
  };
}

function hasOwnText(el: Element): boolean {
  for (const node of el.childNodes) if (node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim()) return true;
  return false;
}

/** The row under the pointer: a hint for an icon in it must not hide the rest of it. */
export function lineBox(owner: Element): Box {
  const own = owner.getBoundingClientRect();
  const row = owner.parentElement?.closest(ROW)?.getBoundingClientRect();
  return row && row.height <= LINE_PX && row.height >= own.height ? row : own;
}
