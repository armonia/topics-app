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
const place = (anchor: Box, obstacles: Box[] = [], group: Box | null = null, pointerX = 0) => {
  const at = placeTip({ anchor, group, tip, pointerX, view, cost: (b) => obstacles.filter((o) => meets(b, o)).length });
  return box(at.left, at.top, tip.width, tip.height);
};

describe('placeTip', () => {
  it('goes under the element when nothing is there', () => {
    const at = place(box(400, 100, 30, 30));
    expect(at.top).toBe(136);
    expect(at.left).toBe(315);
  });

  it('takes the side that covers nothing', () => {
    const anchor = box(400, 300, 30, 30);
    const below = box(0, 330, 1000, 270);
    expect(place(anchor, [below]).bottom).toBeLessThanOrEqual(anchor.top);
    const above = box(0, 0, 1000, 300);
    // Beside it, a hint taller than the element would touch both.
    const beside = placeTip({
      anchor, group: null, tip: { width: 200, height: 24 }, pointerX: 0, view,
      cost: (b) => [below, above].filter((o) => meets(b, o)).length,
    });
    expect(beside.left).toBeGreaterThanOrEqual(anchor.right);
  });

  it('leaves the list when every row around is taken', () => {
    const list = box(0, 0, 250, 600);
    const rows = Array.from({ length: 15 }, (_, i) => box(0, i * 40, 250, 38));
    expect(place(box(200, 200, 20, 38), rows, list).left).toBeGreaterThanOrEqual(list.right);
  });

  it('leaves a toolbar at the head of a column without touching what goes on beside it', () => {
    const column = box(0, 0, 256, 600);
    const taken = [box(0, 6, 65, 34), box(110, 6, 146, 34), box(0, 42, 256, 558), box(256, 6, 744, 28)];
    const at = place(box(72, 6, 34, 34), taken, column);
    expect(taken.some((o) => meets(at, o))).toBe(false);
    expect(at.left).toBeGreaterThanOrEqual(column.right);
  });

  it('never covers its own element, even squeezed against the window', () => {
    for (const anchor of [box(0, 0, 40, 40), box(960, 560, 40, 40), box(0, 280, 1000, 40), box(0, 560, 1000, 40)]) {
      const at = place(anchor);
      expect(meets(at, anchor)).toBe(false);
      expect(at.left).toBeGreaterThanOrEqual(0);
      expect(at.right).toBeLessThanOrEqual(view.width);
    }
  });

  it('follows the pointer along a wide row', () => {
    expect(place(box(0, 100, 900, 30), [], null, 700).left).toBe(600);
  });
});
