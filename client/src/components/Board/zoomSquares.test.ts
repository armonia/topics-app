/**
 * The squares drawn on the flight's sheet: where each one is at a moment of the
 * flight, and how round its corner is.
 *
 * @covers KANBAN-108
 */
import { describe, expect, test } from 'bun:test';
import { cornerOf, speckAt, type Stop } from './zoomSquares';

const box = (left: number, side: number) => ({ left, top: 0, width: side, height: side });

describe('a square on the sheet', () => {
  const path: Stop[] = [[0, box(0, 10), 1], [0.2, box(0, 10), 1], [0.6, box(100, 20), 0], [1, box(100, 20), 0]];

  test('waits, travels in a straight line, and stays where it landed', () => {
    expect(speckAt(path, 0)).toEqual({ box: box(0, 10), alpha: 1 });
    expect(speckAt(path, 0.2)).toEqual({ box: box(0, 10), alpha: 1 });
    const half = speckAt(path, 0.4);
    expect(half.box.left).toBeCloseTo(50);
    expect(half.box.width).toBeCloseTo(15);
    expect(half.alpha).toBeCloseTo(0.5);
    expect(speckAt(path, 1)).toEqual({ box: box(100, 20), alpha: 0 });
  });

  test('keeps the smaller of the two corners of the stylesheet', () => {
    expect(cornerOf('min(2px, 25%)', 10)).toBe(2);
    expect(cornerOf('min(2px, 25%)', 4)).toBe(1);
    expect(cornerOf('2px', 10)).toBe(2);
    expect(cornerOf('', 10)).toBe(0);
  });
});
