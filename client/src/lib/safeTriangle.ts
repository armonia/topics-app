/**
 * THE SAFE TRIANGLE between a menu row and the level it opened.
 *
 * The straight line from a row to a panel beside it crosses the rows below:
 * without this, the first one the pointer touched took the level away. While
 * the pointer stays in the triangle between the point where it left the row and
 * the near edge of the panel, it is on its way there, and nothing else opens.
 *
 * Pure geometry, so the rule is tested without a DOM. Who applies it, and for
 * how long, is `SubmenuItem`.
 */
import type { AnchorRect } from './popoverPosition';

export interface Point { x: number; y: number }

/** A hand does not draw a line: room beside the edges of the triangle, in px. */
const SLACK = 6;

/** Is `p` between `from`, where the pointer left the row, and the panel? */
export function inSafeTriangle(from: Point, p: Point, panel: AnchorRect): boolean {
  const toRight = panel.left + panel.right > 2 * from.x;
  const near = toRight ? panel.left : panel.right;
  const run = Math.abs(near - from.x);
  const done = toRight ? p.x - from.x : from.x - p.x;
  if (done < -SLACK || done > run + SLACK) return false;
  const f = run === 0 ? 1 : Math.min(1, Math.max(0, done / run));
  const top = from.y + (panel.top - from.y) * f - SLACK;
  const bottom = from.y + (panel.bottom - from.y) * f + SLACK;
  return p.y >= Math.min(top, from.y - SLACK) && p.y <= Math.max(bottom, from.y + SLACK);
}

/** How far `p` still is from the near edge of the panel. */
export function distanceToPanel(p: Point, panel: AnchorRect): number {
  return Math.max(panel.left - p.x, p.x - panel.right, 0);
}
