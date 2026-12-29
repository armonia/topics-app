/** @covers CHROME-UNDER-04 */
import { describe, expect, test } from 'bun:test';
import { edgeSpeed } from './useDragEdgeScroll';

describe('edgeSpeed: a list seen from 100 to 600', () => {
  test('still in the middle', () => expect(edgeSpeed(350, 100, 600)).toBe(0));
  test('up near the top, faster closer to it', () => {
    expect(edgeSpeed(190, 100, 600)).toBeLessThan(0);
    expect(edgeSpeed(110, 100, 600)).toBeLessThan(edgeSpeed(190, 100, 600));
  });
  test('over the still head it goes at full speed, not faster', () => expect(edgeSpeed(20, 100, 600)).toBe(-2));
  test('down near the bottom', () => expect(edgeSpeed(590, 100, 600)).toBeGreaterThan(0));
  test('a list with no height does not move', () => expect(edgeSpeed(100, 100, 100)).toBe(0));
});
