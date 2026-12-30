/**
 * A row of chips never shows half of one: what does not fit whole goes behind «more».
 *
 * @covers KANBAN-05
 */
import { expect, test } from 'bun:test';
import { fittingItems } from './fittingItems';

test('all of them when they fit, with no button', () => {
  expect(fittingItems([50, 50, 50], 158, 60, 4)).toBe(3);
});
test('otherwise only the whole ones that leave room for the button', () => {
  expect(fittingItems([50, 50, 50], 157, 60, 4)).toBe(1);
  expect(fittingItems([50, 50, 50], 40, 60, 4)).toBe(0);
});
