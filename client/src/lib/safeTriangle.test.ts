/** @covers MENU-02 */
import { describe, expect, test } from 'bun:test';
import { distanceToPanel, inSafeTriangle } from './safeTriangle';

// A row ends at x 300; its level opens at 304, rows 200-230 to 460.
const right = { left: 304, right: 544, top: 200, bottom: 460 };
const from = { x: 200, y: 230 };

describe('MENU-02: the way to a level', () => {
  test('a diagonal towards the panel is on its way, all along', () => {
    for (let i = 0; i <= 10; i++) {
      expect(inSafeTriangle(from, { x: 200 + i * 10.4, y: 230 + i * 20 }, right)).toBe(true);
    }
  });

  test('straight down the menu is a choice of another row', () => {
    expect(inSafeTriangle(from, { x: 200, y: 262 }, right)).toBe(false);
  });

  test('away from the panel is not on its way', () => {
    expect(inSafeTriangle(from, { x: 160, y: 232 }, right)).toBe(false);
  });

  test('a level flipped to the left has the same triangle, mirrored', () => {
    const left = { left: 40, right: 96, top: 200, bottom: 460 };
    expect(inSafeTriangle(from, { x: 150, y: 300 }, left)).toBe(true);
    expect(inSafeTriangle(from, { x: 240, y: 232 }, left)).toBe(false);
  });

  test('the distance shrinks on the way and is zero inside', () => {
    expect(distanceToPanel({ x: 250, y: 0 }, right)).toBe(54);
    expect(distanceToPanel({ x: 310, y: 0 }, right)).toBe(0);
    expect(distanceToPanel({ x: 560, y: 0 }, right)).toBe(16);
  });
});
