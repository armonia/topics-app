/**
 * Where a hint lands, with the cost of covering things given by hand.
 *
 * @covers TOOLTIP-03
 */
import { describe, expect, it } from 'bun:test';
import { placeTip, type Box } from './tipPlacement';

const view = { width: 1000, height: 600 };
const tip = { width: 200, height: 40 };
const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, right: left + width, bottom: top + height });
const meets = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const place = (anchor: Box, obstacles: Box[] = [], line: Box = anchor, x = 0) => {
  const at = placeTip({ anchor, line, tip, pointer: { x, y: 0 }, view, cost: (b) => obstacles.filter((o) => meets(b, o)).length });
  return box(at.left, at.top, tip.width, tip.height);
};
/** The empty space between two boxes; 0 when they touch or overlap. */
const distance = (a: Box, b: Box) =>
  Math.hypot(Math.max(0, a.left - b.right, b.left - a.right), Math.max(0, a.top - b.bottom, b.top - a.bottom));

describe('placeTip', () => {
  it('goes under the element when nothing is there', () => {
    const at = place(box(400, 100, 30, 30));
    expect(at.top).toBe(136);
    expect(at.left).toBe(315);
  });

  it('takes the side that covers nothing', () => {
    const anchor = box(400, 300, 30, 50);
    const below = box(0, 350, 1000, 250);
    const above = box(0, 0, 1000, 300);
    expect(place(anchor, [below]).bottom).toBeLessThanOrEqual(anchor.top);
    expect(place(anchor, [below, above]).left).toBeGreaterThanOrEqual(anchor.right);
  });

  it('slides along a side to step clear, without leaving the element', () => {
    const anchor = box(400, 300, 30, 30);
    const word = box(330, 330, 60, 60);
    const at = place(anchor, [word, box(0, 0, 1000, 299), box(0, 300, 399, 29), box(431, 300, 500, 29)]);
    expect(meets(at, word)).toBe(false);
    expect(at.top).toBe(336);
    expect(distance(at, anchor)).toBe(6);
  });

  it('stays beside the element however crowded it is, at every edge of the window', () => {
    const everywhere = [box(0, 0, 1000, 600)];
    for (const x of [0, 480, 960]) {
      for (const y of [0, 280, 560]) {
        const anchor = box(x, y, 40, 40);
        const at = place(anchor, everywhere);
        expect(distance(at, anchor)).toBe(6);
        expect(at.left).toBeGreaterThanOrEqual(8);
        expect(at.top).toBeGreaterThanOrEqual(8);
        expect(at.right).toBeLessThanOrEqual(view.width - 8);
        expect(at.bottom).toBeLessThanOrEqual(view.height - 8);
      }
    }
  });

  it('goes past the row an icon sits in, not over it', () => {
    const row = box(0, 200, 250, 34);
    const at = place(box(100, 210, 14, 14), [], row);
    expect(at.top).toBe(row.bottom + 6);
  });

  it('follows the pointer along a wide row', () => {
    expect(place(box(0, 100, 900, 30), [], undefined, 700).left).toBe(600);
  });

  it('stands by the pointer when the element fills the window', () => {
    const at = placeTip({ anchor: box(0, 0, 1000, 600), tip, pointer: { x: 500, y: 300 }, view, cost: () => 0 });
    expect(at).toEqual({ left: 400, top: 318 });
  });
});
