/**
 * Where a hint goes: beside the thing it speaks of, on the side where it covers
 * neither a control nor text. When every side covers something it takes the one
 * that covers least.
 */
import { ROW } from './hoverText';

export interface Box { left: number; top: number; right: number; bottom: number }
export interface Spot { left: number; top: number }

const GAP = 6;
const MARGIN = 8;
/** How far a hint may drift from its element to clear what is next to it. */
const DRIFTS = [0, 20, 40];
/** Wider than this, an element is a row: the hint follows the pointer, not the middle. */
const WIDE_PX = 320;
const CONTROL_COST = 4;
const TEXT_COST = 1;

const CONTROL = `${ROW}, input, textarea, select, [role="switch"], [role="checkbox"], [role="radio"], [role="slider"]`;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max));

/** `cost` prices a box; it may stop counting once past `limit`. */
export function placeTip({ anchor, group, tip, pointerX, view, cost }: {
  anchor: Box;
  /** The list or bar the anchor lives in: beside it there are no sibling rows. */
  group: Box | null;
  tip: { width: number; height: number };
  pointerX: number;
  view: { width: number; height: number };
  cost: (box: Box, limit: number) => number;
}): Spot {
  const center = anchor.right - anchor.left > WIDE_PX
    ? clamp(pointerX, anchor.left, anchor.right)
    : (anchor.left + anchor.right) / 2;
  const left = clamp(center - tip.width / 2, MARGIN, view.width - tip.width - MARGIN);
  const top = clamp((anchor.top + anchor.bottom - tip.height) / 2, MARGIN, view.height - tip.height - MARGIN);

  const spots: Spot[] = [];
  for (const drift of DRIFTS) {
    const away = GAP + drift;
    spots.push(
      { left, top: anchor.bottom + away },
      { left, top: anchor.top - tip.height - away },
      { left: anchor.right + away, top },
      { left: anchor.left - tip.width - away, top },
    );
  }
  if (group) {
    // Outside the list: level with the element, else just under it, past a bar of tabs that goes on beside the list.
    for (const level of [top, anchor.bottom + GAP]) {
      spots.push({ left: group.right + GAP, top: level }, { left: group.left - tip.width - GAP, top: level });
    }
  }

  let best: Spot | null = null;
  let bestCost = Infinity;
  for (const spot of spots) {
    const box = { ...spot, right: spot.left + tip.width, bottom: spot.top + tip.height };
    if (box.left < MARGIN || box.top < MARGIN || box.right > view.width - MARGIN || box.bottom > view.height - MARGIN) continue;
    // Clamped into the window, a side can come back over the element itself.
    if (box.left < anchor.right && box.right > anchor.left && box.top < anchor.bottom && box.bottom > anchor.top) continue;
    const c = cost(box, bestCost);
    if (c < bestCost) { best = spot; bestCost = c; }
    if (c === 0) break;
  }
  // An element as large as the window has no outside: under the pointer's own height.
  return best ?? { left, top: clamp(anchor.bottom + GAP, MARGIN, view.height - tip.height - MARGIN) };
}

/** Prices a box by what is painted under it, on a grid finer than any control. */
export function coverCost(owner: Element): (box: Box, limit: number) => number {
  return (box, limit) => {
    let sum = 0;
    const cols = Math.ceil((box.right - box.left) / 24);
    const rows = Math.ceil((box.bottom - box.top) / 14);
    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) {
        const hit = document.elementFromPoint(
          box.left + ((box.right - box.left) * c) / cols,
          box.top + ((box.bottom - box.top) * r) / rows,
        );
        if (!hit) continue;
        const control = hit.closest(CONTROL);
        if (control && !control.contains(owner)) sum += CONTROL_COST;
        else if (hasOwnText(hit)) sum += TEXT_COST;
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

/** The column, menu or bar around the owner: its outermost ancestor still narrower than half the window. */
export function groupBox(owner: Element): Box | null {
  let group: DOMRect | null = null;
  for (let el = owner.parentElement; el; el = el.parentElement) {
    const box = el.getBoundingClientRect();
    if (box.width > window.innerWidth / 2) break;
    if (box.width > 0) group = box;
  }
  return group;
}
