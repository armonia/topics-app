/** @covers TOUCH-EDGE-01 */
import { describe, expect, test } from 'bun:test';
import { GRIP_REACH_PX, gripBand, gripVerdict } from './edgeGrip';
import { columnDragAt, SIDEBAR_MAX_W, SIDEBAR_MIN_W } from './columnDrag';

describe('the band a finger takes an edge from', () => {
  test('44 around the line, and all of it on the screen when the line is its border', () => {
    expect(gripBand(256, 1194)).toEqual([234, 278]);
    expect(gripBand(6, 1194)).toEqual([0, GRIP_REACH_PX]);
    expect(gripBand(1194, 1194)).toEqual([1150, 1194]);
  });

  test('across the line is the edge\'s, along it is the scroll\'s, and a still finger is nobody\'s yet', () => {
    expect(gripVerdict('x', 9, 2, 8)).toBe('take');
    expect(gripVerdict('x', 2, 9, 8)).toBe('leave');
    expect(gripVerdict('x', 4, 3, 8)).toBe('wait');
    expect(gripVerdict('y', 2, -9, 8)).toBe('take');
    // From the border of the screen the first pixel decides.
    expect(gripVerdict('x', 1, 0, 1)).toBe('take');
    expect(gripVerdict('x', 0, 0, 1)).toBe('wait');
  });
});

describe('the column under a drag', () => {
  const finger = { from: 256, open: 256, finger: true };

  test('it widens and narrows with the finger, between its two ends', () => {
    expect(columnDragAt(finger, 60)).toEqual({ width: 316, shift: 0, closes: false });
    expect(columnDragAt(finger, 900)).toEqual({ width: SIDEBAR_MAX_W, shift: 0, closes: false });
    expect(columnDragAt(finger, -20)).toEqual({ width: SIDEBAR_MIN_W, shift: -12, closes: false });
  });

  test('past the narrowest width it slides away with the finger, and letting go closes it', () => {
    expect(columnDragAt(finger, -100)).toEqual({ width: SIDEBAR_MIN_W, shift: -92, closes: true });
    expect(columnDragAt(finger, -400).shift).toBe(-SIDEBAR_MIN_W);
  });

  test('from closed it comes in at the width it had, and past halfway it stays', () => {
    const closed = { from: 0, open: 300, finger: true };
    expect(columnDragAt(closed, 100)).toEqual({ width: 300, shift: -200, closes: true });
    expect(columnDragAt(closed, 160)).toEqual({ width: 300, shift: -140, closes: false });
    expect(columnDragAt(closed, 340)).toEqual({ width: 340, shift: 0, closes: false });
  });

  test('the mouse keeps its rule: it stops at the narrowest width and closes there', () => {
    const mouse = { from: 256, open: 256, finger: false };
    expect(columnDragAt(mouse, -19)).toEqual({ width: SIDEBAR_MIN_W, shift: 0, closes: false });
    expect(columnDragAt(mouse, -21)).toEqual({ width: SIDEBAR_MIN_W, shift: 0, closes: true });
  });
});
